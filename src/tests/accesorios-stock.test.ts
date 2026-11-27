import assert from 'node:assert/strict';
import { SyncController } from '../modules/sync/sync.controller';
import { AdminController } from '../modules/catalog-admin/admin.controller';
import { SalesSyncService } from '../modules/catalog-admin/sales-sync.service';
import { CatalogProduct } from '../entities/catalog-product.entity';
import { CatalogPublic } from '../entities/catalog-public.entity';
import { StagedProduct } from '../entities/staged-product.entity';
import { SyncLog } from '../entities/sync-log.entity';
import { publicStaged } from '../utils/public-catalog';
import { normalizeCustomerContact } from '../utils/customer-contact';

// Flujo: MacBook publicada (MS-123) + Apple Pencil Pro reservado en Servicios (productoId 815).
const PENCIL = { productoId: 815, nombre: 'Apple Pencil Pro' };

function memoryRepos() {
  const stores = new Map<any, any[]>([CatalogProduct, CatalogPublic, StagedProduct, SyncLog].map((type) => [type, []]));
  const matches = (row: any, where: any) => Object.entries(where).every(([key, value]) => row[key] === value);
  const repo = (type: any) => ({
    findOne: async ({ where }: any) => {
      const list = Array.isArray(where) ? where : [where];
      return stores.get(type)!.find((row) => list.some((w: any) => matches(row, w))) || null;
    },
    find: async ({ where }: any) => stores.get(type)!.filter((row) => (Array.isArray(where) ? where : [where]).some((w: any) => matches(row, w))),
    create: (value: any) => value,
    save: async (value: any) => { stores.get(type)!.push(value); return value; },
    upsert: async (value: any, { conflictPaths }: any) => {
      const rows = stores.get(type)!;
      const old = rows.find((row) => conflictPaths.every((key: string) => row[key] === value[key]));
      if (old) Object.assign(old, value); else rows.push({ id: `${type.name}-${rows.length + 1}`, ...value });
    },
    update: async (where: any, patch: any) => {
      stores.get(type)!.filter((row) => matches(row, where)).forEach((row) => Object.assign(row, patch));
    },
    query: async () => [],
  });
  const locks: string[] = [];
  const em = {
    getRepository: repo,
    query: async (sql: string, params: any[] = []) => {
      if (/UPDATE staged_products/.test(sql)) {
        // Réplica del UPDATE condicional: solo avanza si la revisión guardada es NULL o menor.
        const [id, items, revision] = params;
        const row = stores.get(StagedProduct)!.find((candidate) => candidate.id === id);
        if (!row || !(row.accesorios_stock_revision == null || row.accesorios_stock_revision < revision)) return [[], 0];
        Object.assign(row, { accesorios_stock: JSON.parse(items), accesorios_stock_revision: revision });
        return [[{ id }], 1];
      }
      locks.push(params[0]);
      return [];
    },
  };
  const manager = {
    transaction: async (fn: any) => fn(em),
    // getExistingProtection consulta sold_records: la MacBook aún no tiene venta.
    query: async () => [],
  };
  const controller = new SyncController({ ...repo(CatalogProduct), manager } as any, repo(SyncLog) as any, repo(StagedProduct) as any, repo(CatalogPublic) as any);
  return { stores, controller, locks };
}

async function testSyncReceiver() {
  const { stores, controller, locks } = memoryRepos();
  const send = (key: string, product: any, event = 'product.accessories.updated') =>
    controller.syncProduct(key, { event, product }, 'acc-stock-test');

  // Ficha ya publicada con datos comerciales editados en el catálogo.
  const commercial = {
    id: 'staged-1', source_id: 'src-1', sku: 'MS-123', title: 'MacBook Air M3 13"', price: '4200', status: 'published',
    sale_type: 'OFERTA', min_offer_price: '4000', images: ['/uploads/mba.jpg'], includes: 'Caja + Cubo + Cable',
    notes: JSON.stringify({ tipo: 'macbook', productDetails: 'Impecable' }), stock: 1,
    accesorios_stock: [], accesorios_stock_revision: null,
  };
  stores.get(StagedProduct)!.push({ ...commercial });
  stores.get(CatalogProduct)!.push({ id: 'prod-1', sku: 'MS-123', title: commercial.title, price: '4200', status: 'listed' });
  stores.get(CatalogPublic)!.push({ product_id: 'prod-1', is_published: true });
  const staged = () => stores.get(StagedProduct)![0];

  // Autenticación actual: sin secreto correcto se rechaza.
  await assert.rejects(controller.syncProduct('k0', { event: 'product.accessories.updated', product: { sku: 'svc-123', accesoriosStock: [PENCIL], accesoriosStockRevision: 4 } }, 'incorrecto'));

  // 1. Ficha publicada recibe el Pencil (svc-123 → MS-123) sin tocar datos comerciales.
  const applied = await send('k1', { sku: 'svc-123', accesoriosStock: [PENCIL], accesoriosStockRevision: 4 });
  assert.deepEqual(applied, { ok: true, productAccessoriesUpdated: true });
  assert.deepEqual(staged().accesorios_stock, [PENCIL]);
  assert.equal(staged().accesorios_stock_revision, 4);
  for (const key of ['title', 'price', 'status', 'sale_type', 'min_offer_price', 'images', 'includes', 'notes', 'stock'] as const) {
    assert.deepEqual(staged()[key], (commercial as any)[key], `conserva ${key}`);
  }
  assert.equal(stores.get(CatalogPublic)![0].is_published, true);
  assert.ok(locks.includes('accesorios-stock:MS-123'), 'serializa por SKU normalizado');
  assert.ok(locks.some((key) => String(key).startsWith('accesorios-stock-src:')), 'serializa también por source_id');

  // 2. Reintentos de la misma revisión (misma clave o clave nueva) se confirman.
  assert.deepEqual(await send('k1', { sku: 'svc-123', accesoriosStock: [PENCIL], accesoriosStockRevision: 4 }), { ok: true, productAccessoriesUpdated: true, skipped: 'current' });
  assert.equal((await send('k2', { sku: 'svc-123', accesoriosStock: [PENCIL], accesoriosStockRevision: 4 })).productAccessoriesUpdated, true);

  // 3. La ficha pública solo expone el nombre.
  assert.deepEqual(publicStaged(staged() as any)!.accesorios_stock, ['Apple Pencil Pro']);
  assert.doesNotMatch(JSON.stringify(publicStaged(staged() as any)), /815/);

  // 4. Arreglo vacío (revisión 5) quita el accesorio; reenviar la revisión 4 no lo hace reaparecer.
  assert.equal((await send('k3', { sku: 'svc-123', accesoriosStock: [], accesoriosStockRevision: 5 })).productAccessoriesUpdated, true);
  assert.deepEqual(staged().accesorios_stock, []);
  assert.deepEqual(await send('k4', { sku: 'svc-123', accesoriosStock: [PENCIL], accesoriosStockRevision: 4 }), { ok: true, productAccessoriesUpdated: true, skipped: 'stale' });
  assert.deepEqual(staged().accesorios_stock, []);
  assert.equal(staged().accesorios_stock_revision, 5);

  // 5. product.listed antiguo sobre la ficha protegida no retrocede; uno nuevo sí aplica.
  const listed = await send('k5', { sku: 'svc-123', title: 'Otro título', price: 1, accesoriosStock: [PENCIL], accesoriosStockRevision: 3 }, 'product.listed');
  assert.equal(listed.skipped, 'protected');
  assert.deepEqual(staged().accesorios_stock, []);
  assert.equal(staged().title, commercial.title);
  await send('k6', { sku: 'svc-123', title: 'Otro título', price: 1, accesoriosStock: [PENCIL], accesoriosStockRevision: 6 }, 'product.listed');
  assert.deepEqual(staged().accesorios_stock, [PENCIL]);
  assert.equal(staged().accesorios_stock_revision, 6);
  assert.equal(staged().title, commercial.title, 'listed protegido no cambia datos comerciales');

  // 6. Borrador nuevo vía product.listed guarda los dos campos.
  await send('k7', { id: 900, sku: 'svc-900', title: 'MacBook Pro', price: 5000, status: 'listed', stock: 1, accesoriosStock: [PENCIL], accesoriosStockRevision: 1 }, 'product.listed');
  const draft = stores.get(StagedProduct)!.find((row) => row.sku === 'MS-900');
  assert.deepEqual(draft?.accesorios_stock, [PENCIL]);
  assert.equal(draft?.accesorios_stock_revision, 1);

  // 7. Ficha inexistente: se confirma sin crear nada (product.listed llevará la revisión vigente).
  assert.deepEqual(await send('k8', { sku: 'svc-404', accesoriosStock: [PENCIL], accesoriosStockRevision: 2 }), { ok: true, productAccessoriesUpdated: true, skipped: 'not_found' });
  assert.equal(stores.get(StagedProduct)!.some((row) => row.sku === 'MS-404'), false);

  // 8. Datos inválidos: 400.
  for (const bad of [
    { sku: 'svc-123', accesoriosStock: [PENCIL] },
    { sku: 'svc-123', accesoriosStock: [{ productoId: 0, nombre: 'X' }], accesoriosStockRevision: 7 },
    { sku: 'svc-123', accesoriosStock: [PENCIL, PENCIL], accesoriosStockRevision: 7 },
    { sku: 'svc-123', accesoriosStock: [{ productoId: 1, nombre: '  ' }], accesoriosStockRevision: 7 },
    { sku: 'svc-123', accesoriosStock: 'Apple Pencil', accesoriosStockRevision: 7 },
  ]) {
    await assert.rejects(send('bad', bad), (error: any) => error?.status === 400);
  }
  assert.equal(staged().accesorios_stock_revision, 6);
}

function testSaleSelection() {
  const select = (unit: any, body: any) => (AdminController.prototype as any).accesoriosStockSelection.call({}, unit, body);
  const macbook = { accesorios_stock: [PENCIL], accesorios_stock_revision: 4 };
  assert.deepEqual(select(macbook, { accesoriosStockIds: [815], accesoriosStockRevision: 4 }), { ids: [815], revision: 4 });
  assert.deepEqual(select(macbook, { accesoriosStockIds: [], accesoriosStockRevision: 4 }), { ids: [], revision: 4 });
  assert.deepEqual(select(macbook, {}), { ids: [815], revision: 4 }, 'sin selección: marcados por defecto');
  assert.deepEqual(select({ accesorios_stock: [], accesorios_stock_revision: null }, {}), { ids: null, revision: null });
  // Cliente que sí abrió el modal (manda la unidad) pero sin selección: la ficha cambió tras abrirlo, no se marca todo en silencio.
  const shown = { id: 'u-1', ...macbook };
  assert.throws(() => select(shown, { accesoriosStockUnitId: 'u-1' }), (error: any) => error?.status === 409 && /accesorios incluidos cambiaron/.test(error.message));
  assert.deepEqual(select({ id: 'u-1', accesorios_stock: [], accesorios_stock_revision: 4 }, { accesoriosStockUnitId: 'u-1' }), { ids: [], revision: 4 });
  assert.deepEqual(select(shown, { accesoriosStockUnitId: 'u-1', accesoriosStockIds: [815], accesoriosStockRevision: 4 }), { ids: [815], revision: 4 });
  assert.throws(() => select(macbook, { accesoriosStockIds: [815], accesoriosStockRevision: 3 }), (error: any) => error?.status === 409);
  assert.throws(() => select(macbook, { accesoriosStockIds: [999], accesoriosStockRevision: 4 }), (error: any) => error?.status === 409);
  assert.throws(() => select(macbook, { accesoriosStockIds: ['815'], accesoriosStockRevision: 4 }), (error: any) => error?.status === 400);

  // Grupo sellado: el modal mostró la fila principal pero se vende otra unidad.
  const otherUnit = { id: 'u-2', sku: 'MS-124', accesorios_stock: [PENCIL], accesorios_stock_revision: 2 };
  assert.throws(() => select(otherUnit, { accesoriosStockUnitId: 'u-1', accesoriosStockIds: [], accesoriosStockRevision: 4 }),
    (error: any) => error?.status === 409 && /MS-124/.test(error.message), 'no registra accesorios que nadie revisó');
  assert.throws(() => select(otherUnit, { accesoriosStockUnitId: 'u-1' }), (error: any) => error?.status === 409, 'aunque la unidad mostrada no tuviera revisión');
  assert.deepEqual(select({ id: 'u-2', accesorios_stock: [], accesorios_stock_revision: 1 }, { accesoriosStockUnitId: 'u-1' }), { ids: [], revision: 1 });
  assert.deepEqual(select({ id: 'u-2', accesorios_stock: [], accesorios_stock_revision: null }, { accesoriosStockUnitId: 'u-1' }), { ids: null, revision: null });
  assert.deepEqual(select({ ...otherUnit, id: 'u-1' }, { accesoriosStockUnitId: 'u-1', accesoriosStockIds: [815], accesoriosStockRevision: 2 }), { ids: [815], revision: 2 });
}

function testCustomerContact() {
  assert.equal(normalizeCustomerContact(' 987 654 321 '), '987654321');
  assert.equal(normalizeCustomerContact('+51 987-654-321'), '51987654321');
  assert.equal(normalizeCustomerContact('@Ana.Torres_9'), '@ana.torres_9');
  assert.equal(normalizeCustomerContact('anatorres'), '@anatorres');
  assert.equal(normalizeCustomerContact(''), '');
  for (const bad of ['@ab', '@123', '@ana..t', '@ana torres', '@' + 'a'.repeat(36)]) {
    assert.throws(() => normalizeCustomerContact(bad), (error: any) => error?.status === 400, bad);
  }
}

async function testSaleOutbox() {
  const events = new Map<string, any>();
  const db: any = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.startsWith('CREATE')) return [];
      if (sql.includes('INSERT INTO sale_sync_events')) {
        const id = `${params[0]}:${params[1]}`;
        const old = events.get(id);
        events.set(id, { id, sale_id: params[0], event_type: params[1], status: 'pending', payload: JSON.parse(params[2]), ...(old ? { status: 'pending' } : {}) });
        return [{ id }];
      }
      if (sql.includes("event_type = 'sale.created'") && sql.includes('RETURNING id, status')) {
        const row = events.get(`${params[0]}:sale.created`);
        if (!row) return [[], 0];
        row.payload = { ...row.payload, amount: Number(params[1]), soldAt: params[2] };
        return [[{ id: row.id, status: row.status }], 1];
      }
      if (sql.includes('SELECT * FROM sale_sync_events WHERE id = $1')) return [events.get(params[0])].filter(Boolean);
      if (sql.includes("SET status = 'sent'")) { events.get(params[0]).status = 'sent'; return []; }
      if (sql.includes("SET status = 'failed'")) { events.get(params[0]).status = 'failed'; return []; }
      return [];
    },
  };
  const sent: any[] = [];
  let fail = false;
  process.env.SERVICES_SALES_SYNC_URL = 'http://servicios.test/integrations/catalog-sales/events';
  (globalThis as any).fetch = async (_url: string, init: any) => {
    sent.push(JSON.parse(init.body));
    if (fail) throw new Error('ECONNREFUSED');
    return { ok: true, json: async () => ({ ok: true, status: 'pending_confirmation' }) };
  };
  const service = new SalesSyncService(db);
  const base = { product_id: 'prod-1', sku: 'MS-123', sale_price: 4200, sold_at: '2026-11-26T15:00:00.000Z', exchange_rate: 3.75 };

  // Venta con el Pencil: el registro guarda [815] y la revisión mostrada.
  await service.enqueueAndDispatch('sale.created', { ...base, id: 'sale-con', accesorios_stock_ids: [815], accesorios_stock_revision: 4 });
  assert.deepEqual(sent.at(-1).accesoriosStockIds, [815]);
  assert.equal(sent.at(-1).accesoriosStockRevision, 4);

  // Venta sin el Pencil: [] explícito, no ausencia.
  fail = true;
  await service.enqueueAndDispatch('sale.created', { ...base, id: 'sale-sin', accesorios_stock_ids: [], accesorios_stock_revision: 4 });
  assert.deepEqual(sent.at(-1).accesoriosStockIds, []);
  assert.equal(sent.at(-1).accesoriosStockRevision, 4);
  assert.equal(events.get('sale-sin:sale.created').status, 'failed');

  // Edición de precio/fecha antes de llegar: el reintento conserva la selección original.
  fail = false;
  await service.syncSaleEdit({ ...base, id: 'sale-sin', sale_price: 3900, sold_at: '2026-11-27T15:00:00.000Z' });
  assert.equal(sent.at(-1).amount, 3900);
  assert.deepEqual(sent.at(-1).accesoriosStockIds, []);
  assert.equal(sent.at(-1).accesoriosStockRevision, 4);

  // Reintento manual del alta: mismo payload.
  await service.dispatch('sale-con:sale.created');
  assert.deepEqual(sent.at(-1).accesoriosStockIds, [815]);

  // Edición tras confirmarse el alta: sale.updated no lleva la selección.
  await service.syncSaleEdit({ ...base, id: 'sale-con', sale_price: 4100, accesorios_stock_ids: [815], accesorios_stock_revision: 4 });
  assert.equal(sent.at(-1).eventType, 'sale.updated');
  assert.equal('accesoriosStockIds' in sent.at(-1), false);
  assert.deepEqual(events.get('sale-con:sale.created').payload.accesoriosStockIds, [815]);

  // Ventas de unidades sin revisión de Servicios: el payload no cambia.
  await service.enqueueAndDispatch('sale.created', { ...base, id: 'sale-legacy', accesorios_stock_ids: null, accesorios_stock_revision: null });
  assert.equal('accesoriosStockIds' in sent.at(-1), false);
  assert.equal('accesoriosStockRevision' in sent.at(-1), false);
}

async function testOnModuleInit() {
  const run = async (script: (sql: string) => any) => {
    const calls: string[] = [];
    const staged = { query: async (sql: string) => { calls.push(sql); return script(sql); } };
    const controller = new SyncController({} as any, {} as any, staged as any, {} as any);
    let error: any = null;
    try { await controller.onModuleInit(); } catch (e) { error = e; }
    return { calls, error };
  };
  const both = [{ column_name: 'accesorios_stock' }, { column_name: 'accesorios_stock_revision' }];
  let result = await run(() => both);
  assert.equal(result.calls.length, 1, 'con las columnas presentes no ejecuta ALTER');
  assert.match(result.calls[0], /information_schema.columns/);
  assert.match(result.calls[0], /current_schema()/);
  result = await run((sql) => (/information_schema/.test(sql) ? [{ column_name: 'accesorios_stock' }] : []));
  assert.equal(result.error, null);
  assert.equal(result.calls.filter((sql) => /ALTER TABLE/.test(sql)).length, 2, 'si falta alguna, ejecuta los ALTER');
  let checks = 0;
  result = await run((sql) => {
    if (/ALTER TABLE/.test(sql)) throw new Error('concurrent');
    return ++checks === 1 ? [] : both;
  });
  assert.equal(result.error, null, 'si tras el intento ya están, no relanza');
  const quiet = console.error; console.error = () => {};
  try {
    result = await run((sql) => { if (/ALTER TABLE/.test(sql)) throw new Error('denied'); return []; });
  } finally { console.error = quiet; }
  assert.equal(result.error?.message, 'denied', 'si siguen faltando, relanza');
}

async function main() {
  await testOnModuleInit();
  const env = { secret: process.env.CATALOG_SYNC_SECRET, db: process.env.MACSO_TEST_DATABASE_URL };
  process.env.CATALOG_SYNC_SECRET = 'acc-stock-test';
  process.env.MACSO_TEST_DATABASE_URL = 'mock-only';
  try {
    await testSyncReceiver();
    testSaleSelection();
    testCustomerContact();
    await testSaleOutbox();
    console.log('accesorios-stock: OK');
  } finally {
    if (env.secret === undefined) delete process.env.CATALOG_SYNC_SECRET; else process.env.CATALOG_SYNC_SECRET = env.secret;
    if (env.db === undefined) delete process.env.MACSO_TEST_DATABASE_URL; else process.env.MACSO_TEST_DATABASE_URL = env.db;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
