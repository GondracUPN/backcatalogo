import 'reflect-metadata';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import {
  DEFAULT_EXPERIENCE_FLAGS,
  EXPERIENCE_SETTINGS_KEY,
  ExperienceService,
  normalizeExperience,
  publicExperience,
  validateExperienceInput,
} from '../modules/experience/experience.service';
import { ExperienceController } from '../modules/experience/experience.controller';
import { cleanEvent } from '../modules/analytics/event-ingest';

async function main() {
  // Defaults and normalization: anything unexpected means "disabled".
  assert.deepEqual(normalizeExperience(null), { ...DEFAULT_EXPERIENCE_FLAGS, updatedAt: null, updatedBy: null });
  assert.equal(normalizeExperience({ pricing: 'true', home: 1 }).pricing, false, 'strings do not enable a flag');
  assert.equal(normalizeExperience({ pricing: 'true', home: 1 }).home, false);
  assert.deepEqual(publicExperience(normalizeExperience({ pricing: true, updatedBy: 'admin' })), { ...DEFAULT_EXPERIENCE_FLAGS, pricing: true });

  // Validation: only the four boolean keys.
  const all = { pricing: true, delivery: false, home: true, productPages: false };
  assert.deepEqual(validateExperienceInput(all), all);
  assert.throws(() => validateExperienceInput({ ...all, cloak: true }), /desconocidas/);
  assert.throws(() => validateExperienceInput({ ...all, pricing: 'yes' }));
  assert.throws(() => validateExperienceInput({ pricing: true }), 'missing keys are rejected');
  assert.throws(() => validateExperienceInput(null));

  // Real PostgreSQL in WASM memory: no .env, network or production data.
  const pg = new PGlite();
  const query = async (sql: string, params: any[] = []) => (await pg.query(sql, params)).rows as any[];
  await pg.exec(`CREATE TABLE products(id int PRIMARY KEY, price numeric); INSERT INTO products VALUES (1, 1299.99);`);
  const service = new ExperienceService({ query } as any);

  assert.deepEqual(await service.get(), { ...DEFAULT_EXPERIENCE_FLAGS, updatedAt: null, updatedBy: null }, 'table created on demand, all off');
  const saved = await service.save(all, 'admin');
  assert.equal(saved.pricing, true);
  assert.equal(saved.updatedBy, 'admin');
  assert.ok(saved.updatedAt);
  // Persisted (survives a new service instance, i.e. a restart).
  const reread = await new ExperienceService({ query } as any).get();
  assert.equal(reread.home, true);
  assert.equal(reread.delivery, false);
  // Saving "restore previous" only rewrites this one settings row.
  await service.save(DEFAULT_EXPERIENCE_FLAGS, 'admin');
  assert.equal((await service.get()).pricing, false);
  const rows = await query(`SELECT key FROM catalog_settings`);
  assert.deepEqual(rows.map((row) => row.key), [EXPERIENCE_SETTINGS_KEY]);
  assert.deepEqual(await query(`SELECT price::text FROM products`), [{ price: '1299.99' }], 'products untouched');

  // Controller: public read never fails; admin endpoints require ADMIN.
  const auth = { verifyToken: (token: string) => ({ role: token === 'admin' ? 'ADMIN' : 'VENDEDOR', username: token, sub: 1 }) };
  const controller = new ExperienceController(service, auth as any);
  assert.deepEqual(await controller.publicFlags(), { flags: DEFAULT_EXPERIENCE_FLAGS });
  await assert.rejects(() => controller.get(''), /Unauthorized/i);
  await assert.rejects(() => controller.save('Bearer seller', { flags: all }), /Forbidden/i);
  const response = await controller.save('Bearer admin', { flags: all });
  assert.equal(response.settings.pricing, true);
  assert.deepEqual((await controller.publicFlags()).flags, all);
  const broken = new ExperienceController({ get: async () => { throw new Error('db down'); } } as any, auth as any);
  assert.deepEqual(await broken.publicFlags(), { flags: DEFAULT_EXPERIENCE_FLAGS }, 'fallback to previous presentation');

  // Analytics: new commercial events are accepted with whitelisted metadata only.
  const event = cleanEvent({ type: 'click_budget', source: 'home_budget', budget: 'hasta-2000', experience: 'p1d0h1f0', cta: 'evil' }, { consent: false });
  assert.equal(event?.event_type, 'click_budget');
  assert.equal(event?.metadata?.placement, 'home_budget');
  assert.equal(event?.metadata?.budget, 'hasta-2000');
  assert.equal(event?.metadata?.experience, 'p1d0h1f0');
  assert.equal(event?.metadata?.cta, null);
  assert.equal(cleanEvent({ type: 'click_map', experience: 'x<script>' }, { consent: false })?.metadata?.experience, null);
  assert.equal(cleanEvent({ type: 'purchase' }, { consent: false }), null, 'unknown events still dropped');

  console.log('experience.test.ts ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
