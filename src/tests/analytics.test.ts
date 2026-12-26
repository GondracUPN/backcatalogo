import { strict as assert } from 'assert';
import { classifySource, cleanEvent } from '../modules/analytics/event-ingest';
import { PGlite } from '@electric-sql/pglite';
import { AnalyticsService, extractModels, extractStorage, parseRange } from '../modules/analytics/analytics.service';
import { AnalyticsEvents1745000000000 } from '../migrations/1745000000000-AnalyticsEvents';

const now = new Date('2026-10-14T20:00:00Z');

// Sin consentimiento: se descartan identificadores (solo cuenta en totales)
const anon = cleanEvent({ type: 'page_view', landing: true, path: '/c/iphone', referrerHost: 'www.google.com' }, { consent: false, sessionId: 'abcdef12-3456', visitorId: 'zzzzzzzz-1111', now, ownHost: 'macsomenos.com' })!;
assert.equal(anon.session_id, null);
assert.equal(anon.visitor_id, null);
assert.equal(anon.source, 'search');

// Con consentimiento se guardan los identificadores aleatorios
const withConsent = cleanEvent({ type: 'view_product', productId: '11111111-1111-1111-1111-111111111111', category: 'IPHONE' }, { consent: true, sessionId: 'abcdef12-3456', visitorId: 'visitor-0001', now })!;
assert.equal(withConsent.session_id, 'abcdef12-3456');
assert.equal(withConsent.category, 'iphone');
assert.equal(withConsent.source, null, 'la procedencia solo se calcula en la página de entrada');

// Tipos desconocidos, ids mal formados y horas futuras
assert.equal(cleanEvent({ type: 'hack' }, { consent: true, now }), null);
assert.equal(cleanEvent({ type: 'view_product', productId: 'x; drop table' }, { consent: true, now })!.product_id, null);
assert.equal(cleanEvent({ type: 'page_view', at: '2030-01-01' }, { consent: false, now })!.occurred_at, now);
assert.equal(cleanEvent({ type: 'page_view' }, { consent: true, sessionId: '<script>', now })!.session_id, null);

// Búsquedas: texto normalizado y resultados; duración limitada
const search = cleanEvent({ type: 'search_product', query: '  iPhone   15 PRO  ', results: 0 }, { consent: false, now })!;
assert.equal(search.query, 'iphone 15 pro');
assert.equal(search.results, 0);
assert.equal(cleanEvent({ type: 'product_leave', durationMs: 99999999 }, { consent: false, now })!.duration_ms, 30 * 60_000);

// Procedencia
assert.equal(classifySource({ utmSource: 'facebook', utmMedium: 'cpc' }), 'campaign');
assert.equal(classifySource({ gclid: true }), 'campaign');
assert.equal(classifySource({ referrerHost: 'l.instagram.com' }), 'social');
assert.equal(classifySource({ referrerHost: 'www.macsomenos.com', ownHost: 'macsomenos.com' }), 'direct');
assert.equal(classifySource({ referrerHost: 'blog.ejemplo.pe' }), 'referral');
assert.equal(classifySource({}), 'direct');

// Periodos: anterior de la misma duración; límites de agrupación
const r = parseRange('2026-10-01T05:00:00Z', '2026-10-08T05:00:00Z', 'day');
assert.equal(r.prevFrom.toISOString(), '2026-09-24T05:00:00.000Z');
assert.equal(r.prevTo.toISOString(), '2026-10-01T05:00:00.000Z');
assert.throws(() => parseRange('2026-01-01T00:00:00Z', '2026-10-01T00:00:00Z', 'hour'), /Demasiados puntos/);
assert.throws(() => parseRange('2026-10-08T00:00:00Z', '2026-10-01T00:00:00Z', 'day'), /anterior/);

// Modelos y capacidades buscados
assert.deepEqual(extractModels('iphone 15 pro max 256gb'), ['iPhone 15 Pro Max']);
assert.deepEqual(extractModels('macbook air m2'), ['MacBook Air M2']);
assert.deepEqual(extractModels('ipad mini'), ['iPad Mini']);
assert.deepEqual(extractModels('watch ultra 2'), ['Apple Watch Ultra 2']);
assert.deepEqual(extractStorage('iphone 15 256gb y 1 tb'), ['256 GB', '1 TB']);

console.log('analytics.test.ts ok');

// Conversiones: origen y datos públicos sobreviven la normalización sin PII.
const contact = cleanEvent({ type: 'click_whatsapp', source: 'card', product_title: 'MacBook Air', sku: 'MBA-001', utmSource: 'Instagram', utmMedium: 'social', utmCampaign: 'equipos', phone: '999999999', conversation: 'privada', metadata: { phone: '999999999' } }, { consent: false, now })!;
assert.equal(contact.source, null);
assert.equal(contact.utm_source, 'instagram');
assert.deepEqual(contact.metadata, { placement: 'card', product_title: 'MacBook Air', sku: 'MBA-001', experience: null, cta: null, budget: null });
assert.equal(contact.visitor_id, null);
assert.equal(cleanEvent({ type: 'click_whatsapp', source: 'arbitrary' }, { consent: false, now })!.metadata!.placement, null);
for (const type of ['click_reviews', 'click_deliveries', 'click_category']) assert.ok(cleanEvent({ type }, { consent: false, now }));

// Carrito, WhatsApp desde un equipo y WhatsApp genérico se cuentan por separado (con SQL real).
void (async () => {
  const pg = new PGlite();
  try {
    await new AnalyticsEvents1745000000000().up({ query: (sql: string) => pg.query(sql) } as any);
    const service = new AnalyticsService({ query: async (sql: string, values?: unknown[]) => (await pg.query(sql, values as any[])).rows } as any);
    const product = '11111111-1111-1111-1111-111111111111';
    const add = async (type: string, sessionId: string | null, extra: Record<string, unknown> = {}) =>
      service.insert([cleanEvent({ type, ...extra }, { consent: Boolean(sessionId), sessionId, now })!]);
    await add('page_view', 'sesion-0001', { landing: true, utmSource: 'facebook', utmMedium: 'cpc' });
    await add('click_whatsapp', 'sesion-0001', { productId: product });
    await add('add_to_cart', 'sesion-0001', { productId: product }); // también usó el carrito: cuenta como carrito
    await add('click_whatsapp', 'sesion-0002', { productSlug: 'macbook-air' });
    await add('click_whatsapp', 'sesion-0002'); // equipo + genérico: cuenta como equipo
    for (let i = 0; i < 3; i += 1) await add('click_whatsapp', 'sesion-0003', { source: 'floating' }); // la misma persona, 3 clics
    await add('click_whatsapp', null); // sin consentimiento: clic sin persona
    await add('click_delivery_quote', null);

    const range = parseRange('2026-10-14T00:00:00Z', '2026-10-15T00:00:00Z', 'day');
    const overview: any = await service.overview(range);
    const now_ = (key: string) => overview.comparison[key].current;
    assert.deepEqual([now_('add_to_cart'), now_('whatsapp_product'), now_('whatsapp_general'), now_('delivery_quotes')], [1, 2, 5, 1]);
    assert.deepEqual(overview.people, { cart: 1, whatsapp_product: 1, whatsapp_general: 1 });
    const sum = (key: string) => overview.series.reduce((total: number, point: any) => total + point[key], 0);
    assert.deepEqual([sum('add_to_cart'), sum('whatsapp_product'), sum('whatsapp_general')], [1, 2, 5]);

    const funnel: any = await service.funnel(range);
    assert.deepEqual(funnel.stages.map((stage: any) => stage.key), ['views', 'cart', 'requests', 'confirmed', 'sold']);
    assert.equal(funnel.stages[1].n, 1, 'WhatsApp ya no infla el embudo');
    assert.deepEqual(funnel.whatsapp, { product: 2, general: 5, deliveryQuotes: 1 });

    const campaign: any = (await service.sources(range)).campaigns[0];
    assert.deepEqual([campaign.add_to_cart, campaign.whatsapp_product, campaign.whatsapp_general], [1, 1, 0]);
    console.log('analytics.test.ts: intereses separados ok');
  } finally {
    await pg.close();
  }
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
