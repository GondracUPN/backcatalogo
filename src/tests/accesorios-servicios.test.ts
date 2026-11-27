import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { FindOperator } from 'typeorm';
import { SyncController } from '../modules/sync/sync.controller';
import { AdminController, withoutCost } from '../modules/catalog-admin/admin.controller';
import { SalesSyncService } from '../modules/catalog-admin/sales-sync.service';
import { AccessoryCompatibilityController, ServicesAccessoriesController } from '../modules/catalog-admin/services-accessories.controller';
import { ServicesAccessoriesClient } from '../modules/catalog-admin/services-accessories.client';
import { publicStaged } from '../utils/public-catalog';
import { effectiveCompatibleModels } from '../utils/accessory-compatibility';
import { CatalogProduct } from '../entities/catalog-product.entity';
import { CatalogPublic } from '../entities/catalog-public.entity';
import { StagedProduct } from '../entities/staged-product.entity';
import { SyncLog } from '../entities/sync-log.entity';
import { SoldRecordsQuantity1792454800000 } from '../migrations/1792454800000-SoldRecordsQuantity';

// Escenario ACC-433: lote de 17 cables USB-C; se reserva 1 en el equipo MS-123 y se venden sueltos.
const SECRET = 'servicios-test-secret';
const TABLES: Record<string, any> = { CatalogProduct: 'products', CatalogPublic: 'catalog_public', StagedProduct: 'staged_products', SyncLog: 'sync_logs' };

const DDL = `
CREATE TABLE staged_products (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, source_id uuid UNIQUE, sku text, title text, price numeric(12,2) DEFAULT 0,
  iphone_model text, iphone_number int, storage_gb int, battery_cycles int, battery_health int, color text, includes text, includes_extra text, keyboard_layout text,
  accesorios_stock jsonb NOT NULL DEFAULT '[]'::jsonb, accesorios_stock_revision int, variant_group text, sale_type text, discount numeric(12,2), final_price numeric(12,2),
  min_offer_price numeric(12,2), stock int DEFAULT 0, status text DEFAULT 'draft', product_condition text, presentation text, category text, tags text[],
  images jsonb NOT NULL DEFAULT '[]'::jsonb, notes text, owner_user_id int, photos_hold boolean DEFAULT false, photos_hold_reason text, photos_hold_at timestamptz,
  updated_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now());
CREATE TABLE products (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, sku text UNIQUE, title text, price numeric(12,2) DEFAULT 0, iphone_model text, iphone_number int,
  storage_gb int, battery_cycles int, battery_health int, color text, includes text, includes_extra text, keyboard_layout text, variant_group text, sale_type text,
  discount numeric(12,2), final_price numeric(12,2), min_offer_price numeric(12,2), cart_id text, status text DEFAULT 'draft', product_condition text, presentation text,
  stock int DEFAULT 0, photos_hold boolean DEFAULT false, photos_hold_reason text, photos_hold_at timestamptz, updated_at timestamptz DEFAULT now(), created_at timestamptz DEFAULT now());
CREATE TABLE catalog_public (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, product_id uuid UNIQUE, slug text, sort_order int DEFAULT 0, is_published boolean DEFAULT false,
  category text, tags text[], images jsonb DEFAULT '[]'::jsonb, seo_title text, seo_desc text, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now());
CREATE TABLE sync_logs (id uuid DEFAULT gen_random_uuid() PRIMARY KEY, idem_key text UNIQUE, received_at timestamptz DEFAULT now());
CREATE TABLE cart_items (id uuid DEFAULT gen_random_uuid() PRIMARY KEY);
`;

const jsonValue = (value: any) => (value !== null && typeof value === 'object' && !(value instanceof Date) && !Array.isArray(value)) || (Array.isArray(value) && value.some((v) => typeof v === 'object'))
  ? JSON.stringify(value) : value;

async function buildWorld() {
  const pg = new PGlite();
  await pg.exec(DDL);
  const sql = async (text: string, params: any[] = []) => (await pg.query(text, params)).rows as any[];

  const whereClause = (where: any, params: any[]) => {
    const list = Array.isArray(where) ? where : [where];
    return list.map((w) => '(' + (Object.entries(w).map(([key, value]) => {
      if (value instanceof FindOperator && (value as any).type === 'isNull') return `${key} IS NULL`;
      params.push(value);
      return `${key} = $${params.length}`;
    }).join(' AND ') || 'true') + ')').join(' OR ');
  };
  const repoFor = (type: any) => {
    const table = TABLES[type.name];
    const insertSql = (values: any, tail = '') => {
      const entries = Object.entries(values).filter(([, v]) => v !== undefined);
      return {
        text: `INSERT INTO ${table} (${entries.map(([k]) => k).join(',')}) VALUES (${entries.map((_, i) => `$${i + 1}`).join(',')}) ${tail}`,
        params: entries.map(([, v]) => jsonValue(v)),
        keys: entries.map(([k]) => k),
      };
    };
    return {
      findOne: async ({ where }: any) => { const p: any[] = []; return (await sql(`SELECT * FROM ${table} WHERE ${whereClause(where, p)} LIMIT 1`, p))[0] || null; },
      find: async ({ where }: any) => { const p: any[] = []; return sql(`SELECT * FROM ${table} WHERE ${whereClause(where, p)}`, p); },
      create: (value: any) => value,
      // Como TypeORM: con id existente actualiza la fila, si no la inserta.
      save: async (value: any) => {
        const q = insertSql(value);
        const sets = q.keys.filter((k) => k !== 'id').map((k) => `${k} = EXCLUDED.${k}`).join(', ');
        await sql(q.text.trimEnd() + (value.id ? ` ON CONFLICT (id) DO UPDATE SET ${sets}` : ''), q.params);
        return value;
      },
      insert: async (value: any) => { const q = insertSql(value); await sql(q.text, q.params); },
      upsert: async (value: any, { conflictPaths }: any) => {
        const q = insertSql(value);
        const sets = q.keys.filter((k) => !conflictPaths.includes(k)).map((k) => `${k} = EXCLUDED.${k}`).join(', ');
        await sql(q.text.trimEnd() + ` ON CONFLICT (${conflictPaths.join(',')}) DO ${sets ? `UPDATE SET ${sets}` : 'NOTHING'}`, q.params);
        return { identifiers: [{}] };
      },
      update: async (where: any, patch: any) => {
        const entries = Object.entries(patch).filter(([, v]) => v !== undefined);
        const params: any[] = entries.map(([, v]) => jsonValue(v));
        const set = entries.map(([k], i) => `${k} = $${i + 1}`).join(', ');
        await sql(`UPDATE ${table} SET ${set} WHERE ${whereClause(where, params)}`, params);
      },
      createQueryBuilder: () => {
        let text = ''; let value: any;
        const builder: any = {
          where: (clause: string, params: any) => { text = clause.replace(/staged\./g, '').replace(/:\w+/, '$1'); value = Object.values(params)[0]; return builder; },
          getOne: async () => (await sql(`SELECT * FROM ${table} WHERE ${text} LIMIT 1`, [value]))[0] || null,
        };
        return builder;
      },
    };
  };
  const manager: any = {
    query: sql,
    getRepository: repoFor,
    update: async (type: any, where: any, patch: any) => repoFor(type).update(where, patch),
    transaction: async (fn: any) => fn(manager),
  };
  const repo = (type: any) => ({ ...repoFor(type), manager });
  const sync = new SyncController(repo(CatalogProduct) as any, repo(SyncLog) as any, repo(StagedProduct) as any, repo(CatalogPublic) as any);
  const tokens: Record<string, any> = {
    admin: { role: 'ADMIN', sub: 1 },
    seller: { role: 'VENDEDOR', sub: 7, canViewServiceInventory: true },
    private: { role: 'VENDEDOR', sub: 9, canViewServiceInventory: false },
  };
  const auth: any = { verifyToken: (token: string) => { if (!tokens[token]) throw new Error('bad token'); return tokens[token]; } };
  const salesSync = new SalesSyncService(manager);
  const admin = new AdminController(auth, repo(StagedProduct) as any, repo(CatalogPublic) as any, repo(CatalogProduct) as any, {} as any, {} as any, salesSync, null as any);
  const proxy = new ServicesAccessoriesController(auth, repo(StagedProduct) as any, new ServicesAccessoriesClient());
  return { pg, sql, sync, admin, proxy, salesSync, auth };
}

async function main() {
  const env = { secret: process.env.CATALOG_SYNC_SECRET, db: process.env.MACSO_TEST_DATABASE_URL, url: process.env.SERVICES_SALES_SYNC_URL, fetch: globalThis.fetch };
  process.env.CATALOG_SYNC_SECRET = SECRET;
  process.env.MACSO_TEST_DATABASE_URL = 'mock-only';
  process.env.SERVICES_SALES_SYNC_URL = 'https://servicios.test/integrations/catalog-sales/events';
  const events: Array<{ eventId: string; payload: any; secret: string | undefined }> = [];
  const proxied: Array<{ url: string; method: string; headers: any; redirect: any; body: any }> = [];
  let serviciosHandler: (call: { method: string; body: any }) => { status: number; body: any } = () => ({ status: 500, body: {} });
  (globalThis as any).fetch = async (url: string, init: any) => {
    if (String(url).includes('/integrations/catalog-sales/product-accessories/')) {
      const call = { url: String(url), method: init.method, headers: init.headers, redirect: init.redirect, body: init.body ? JSON.parse(init.body) : undefined };
      proxied.push(call);
      const { status, body } = serviciosHandler({ method: call.method, body: call.body });
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    }
    events.push({ eventId: init.headers['x-macso-event-id'], payload: JSON.parse(init.body), secret: init.headers['x-sync-secret'] });
    return { ok: true, status: 200, json: async () => ({ ok: true, status: 'pending_confirmation' }) };
  };
  try {
    const { sql, sync, admin, proxy, pg, auth } = await buildWorld();
    const stagedRow = async (sku: string) => (await sql('SELECT * FROM staged_products WHERE sku = $1', [sku]))[0];
    const send = (key: string, product: any, event = 'accessory.snapshot') => sync.syncProduct(key, { event, product }, SECRET);
    const snapshot = (key: string, stock: number, confirmedSales: string[] = []) => send(key, {
      sku: 'acc-lot-433', selected: true, stock, title: 'Cable USB-C', price: 25, costoCompraUnitario: 12.5, accessoryCode: 433,
      productCondition: 'Nuevo', confirmedSales,
    });
    const saleBody = (extra: any = {}) => ({ saleDate: '2026-11-26', name: 'Ana', phone: '987654321', ...extra });
    const status = async (promise: Promise<any>) => { try { await promise; return 200; } catch (e: any) { return e?.status ?? e?.getStatus?.() ?? 500; } };
    const sale = async (sku: string) => (await sql('SELECT * FROM sold_records WHERE sku = $1 ORDER BY created_at DESC', [sku]))[0];
    const lastEvent = () => events[events.length - 1];

    // --- Equipos MS-123 y MS-124 ya sincronizados desde Servicios (revisión 3).
    const equipo = async (sku: string, accesorios: any[], revision: number) => {
      await sql(`INSERT INTO staged_products (source_id, sku, title, price, stock, status, category, product_condition, images, notes, sale_type, accesorios_stock, accesorios_stock_revision)
        VALUES ($1,$2,$3,4200,1,'draft','macbook','Usado','["/uploads/wm-mac.jpg"]'::jsonb,'{}','VENTA_SIMPLE',$4::jsonb,$5)`, [randomUUID(), sku, `MacBook ${sku}`, JSON.stringify(accesorios), revision]);
    };
    await equipo('MS-123', [], 3);
    await equipo('MS-124', [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }], 5);
    const ms123 = (await stagedRow('MS-123')).id as string;

    // --- 1. Snapshot del lote: 17 unidades, costo guardado en notes, y sin stock suelto para accesorios incluidos.
    await snapshot('s1', 17);
    let acc = await stagedRow('acc-lot-433');
    assert.equal(acc.stock, 17);
    assert.equal(JSON.parse(acc.notes).costoCompraUnitario, 12.5, 'costo unitario en notes');
    assert.equal((await sql(`SELECT stock FROM products WHERE sku = 'acc-lot-433'`))[0].stock, 17);
    await send('listed-1', { id: 123, sku: 'svc-123', title: 'MacBook', price: 4200, status: 'listed', stock: 1, accesoriosStock: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }], accesoriosStockRevision: 2 }, 'product.listed');
    assert.deepEqual((await stagedRow('MS-123')).accesorios_stock, [], 'ficha protegida/no más nueva: no retrocede');
    assert.equal((await sql(`SELECT count(*)::int AS n FROM staged_products WHERE category = 'accesorios'`))[0].n, 1, 'no crea stock suelto');
    // parseAccesoriosStock: costo inválido => 400; null permitido.
    for (const bad of [-1, 'x', Infinity]) {
      assert.equal(await status(send('bad-cost', { sku: 'svc-123', accesoriosStock: [{ productoId: 1, nombre: 'X', costoCompraUnitario: bad }], accesoriosStockRevision: 9 }, 'product.accessories.updated')), 400, String(bad));
    }
    assert.equal((await send('null-cost', { sku: 'svc-404', accesoriosStock: [{ productoId: 1, nombre: 'X', costoCompraUnitario: null }], accesoriosStockRevision: 9 }, 'product.accessories.updated')).productAccessoriesUpdated, true);

    // --- 2. GET proxy.
    const card = {
      productoId: 123, revision: 3, accesorios: [],
      disponibles: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5, codigoInventario: 433, disponible: 17, comprador: null }, { productoId: 434, nombre: 'Cable USB-C', costoCompraUnitario: 14, codigoInventario: 434, disponible: 3, comprador: null, fusionAccesorioId: 433 }, { productoId: 435, nombre: 'X', costoCompraUnitario: 1, codigoInventario: 435, disponible: 1, comprador: null, fusionAccesorioId: 'x' }],
    };
    serviciosHandler = () => ({ status: 200, body: card });
    const got: any = await proxy.get('Bearer admin', ms123);
    assert.deepEqual(got.disponibles[0], { productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5, codigo: 'ACC-433', disponible: 17, fusionAccesorioId: null });
    assert.equal(got.disponibles[1].fusionAccesorioId, 433, 'lotes fusionados en Servicios llegan con su grupo');
    assert.equal(got.disponibles[2].fusionAccesorioId, null, 'grupo inválido se ignora');
    assert.equal(proxied[0].url, 'https://servicios.test/integrations/catalog-sales/product-accessories/MS-123');
    assert.equal(proxied[0].headers['x-sync-secret'], SECRET);
    assert.equal(proxied[0].redirect, 'error');
    assert.equal(((await proxy.get('Bearer seller', ms123)) as any).disponibles[0].costoCompraUnitario, null, 'costos solo para ADMIN');
    assert.equal(await status(proxy.get('Bearer private', ms123)), 401, 'vendedor privado no ve el inventario de Servicios');
    assert.equal(await status(proxy.get('', ms123)), 401);
    assert.equal(await status(proxy.get('Bearer admin', acc.id)), 400, 'un accesorio no está vinculado a un equipo');
    await sql(`INSERT INTO staged_products (source_id, sku, title, status, category) VALUES ($1,'OTRO-1','Otro','draft','macbook')`, [randomUUID()]);
    assert.equal(await status(proxy.get('Bearer admin', (await stagedRow('OTRO-1')).id)), 400, 'SKU no MS-<n>');
    await sql(`UPDATE staged_products SET status = 'sold' WHERE sku = 'MS-124'`);
    assert.equal(await status(proxy.get('Bearer admin', (await stagedRow('MS-124')).id)), 400, 'equipo vendido no se edita');
    await sql(`UPDATE staged_products SET status = 'draft' WHERE sku = 'MS-124'`);
    serviciosHandler = () => ({ status: 400, body: { message: 'SKU no vinculado' } });
    assert.equal(await status(proxy.get('Bearer admin', ms123)), 400);
    serviciosHandler = () => ({ status: 500, body: { message: 'secreto interno' } });
    const failure: any = await proxy.get('Bearer admin', ms123).catch((e) => e);
    assert.equal(failure.status, 502);
    assert.doesNotMatch(String(failure.message), /secreto interno/, 'no filtra el detalle interno');
    const unreachable = globalThis.fetch;
    (globalThis as any).fetch = async () => { throw new Error('ECONNREFUSED'); };
    assert.equal(await status(proxy.get('Bearer admin', ms123)), 502);
    (globalThis as any).fetch = unreachable;
    delete process.env.SERVICES_SALES_SYNC_URL;
    assert.equal(await status(proxy.get('Bearer admin', ms123)), 503, 'sin configuración');
    process.env.SERVICES_SALES_SYNC_URL = 'https://servicios.test/integrations/catalog-sales/events';

    // --- 3. PUT proxy: 409 no cambia nada local.
    // El PUT consulta antes la selección vigente (GET) para saber qué lotes reserva o libera.
    const servicios = (current: { revision: number; accesorios: any[] }, put: { status: number; body: any }) => (call: { method: string }) =>
      call.method === 'PUT' ? put : { status: 200, body: { productoId: 123, revision: current.revision, accesorios: current.accesorios, disponibles: [] } };
    serviciosHandler = servicios({ revision: 3, accesorios: [] }, { status: 409, body: { message: 'La ficha cambió. Vuelve a cargar.' } });
    const conflict: any = await proxy.put('Bearer admin', ms123, { revision: 3, productoIds: [433] }).catch((e) => e);
    assert.equal(conflict.status, 409);
    assert.match(conflict.message, /ficha cambió/);
    let unit = await stagedRow('MS-123');
    assert.deepEqual([unit.accesorios_stock, unit.accesorios_stock_revision], [[], 3]);
    for (const bad of [{ revision: 3 }, { revision: -1, productoIds: [] }, { revision: 3, productoIds: [433, 433] }, { revision: 3, productoIds: ['433'] }, { revision: 3, productoIds: Array.from({ length: 31 }, (_, i) => i + 1) }]) {
      assert.equal(await status(proxy.put('Bearer admin', ms123, bad)), 400);
    }
    // PUT correcto: Servicios devuelve revision+1 y el accesorio con costo; se aplica local al instante.
    serviciosHandler = servicios({ revision: 3, accesorios: [] }, { status: 200, body: { revision: 4, accesorios: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }] } });
    const put: any = await proxy.put('Bearer admin', ms123, { revision: 3, productoIds: [433] });
    assert.deepEqual(put, { ok: true, revision: 4, accesorios: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }] });
    assert.deepEqual(proxied.at(-1)!.body, { revision: 3, productoIds: [433] });
    assert.equal(proxied.at(-1)!.method, 'PUT');
    unit = await stagedRow('MS-123');
    assert.deepEqual(unit.accesorios_stock, [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }]);
    assert.equal(unit.accesorios_stock_revision, 4);
    assert.equal(unit.status, 'draft');
    assert.equal(unit.title, 'MacBook MS-123', 'no toca datos comerciales');
    assert.equal((await stagedRow('acc-lot-433')).stock, 16, 'el lote reservado se descuenta al momento en el inventario del catálogo');
    assert.equal((await sql(`SELECT stock FROM products WHERE sku = 'acc-lot-433'`))[0].stock, 16);
    // El evento posterior de Servicios con la misma revisión se confirma sin cambios.
    assert.equal((await send('late', { sku: 'svc-123', accesoriosStock: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }], accesoriosStockRevision: 4 }, 'product.accessories.updated')).skipped, 'current');
    // Vendedor con permiso: no ve costos en la respuesta.
    serviciosHandler = servicios({ revision: 5, accesorios: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }] }, { status: 200, body: { revision: 5, accesorios: [] } });
    assert.deepEqual(await proxy.put('Bearer seller', (await stagedRow('MS-124')).id, { revision: 5, productoIds: [] }), { ok: true, revision: 5, accesorios: [] });
    assert.equal((await stagedRow('acc-lot-433')).stock, 17, 'retirar devuelve la unidad');
    serviciosHandler = servicios({ revision: 5, accesorios: [] }, { status: 200, body: { revision: 6, accesorios: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }] } });
    assert.equal(((await proxy.put('Bearer seller', (await stagedRow('MS-124')).id, { revision: 5, productoIds: [433] })) as any).accesorios[0].costoCompraUnitario, null);
    assert.equal((await stagedRow('MS-124')).accesorios_stock_revision, 6);
    assert.equal((await stagedRow('acc-lot-433')).stock, 16);
    // Revisión desfasada: no se ajusta el stock local (lo fijará el snapshot).
    serviciosHandler = servicios({ revision: 9, accesorios: [] }, { status: 200, body: { revision: 10, accesorios: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }] } });
    await proxy.put('Bearer admin', ms123, { revision: 4, productoIds: [433] }).catch(() => null);
    assert.equal((await stagedRow('acc-lot-433')).stock, 16, 'sin coincidencia de revisión no ajusta');
    await sql(`UPDATE staged_products SET accesorios_stock = $1::jsonb, accesorios_stock_revision = 4 WHERE sku = 'MS-123'`, [JSON.stringify([{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }])]);
    // Se vuelve a la revisión 5 con el cable para probar la venta "sin cable".
    await sql(`UPDATE staged_products SET accesorios_stock_revision = 5 WHERE sku = 'MS-124'`);

    // --- 4. Snapshot posterior: Servicios ya reservó 1 => stock 16. Guardar como Usado conserva 16 (no 1).
    await snapshot('s2', 16);
    acc = await stagedRow('acc-lot-433');
    assert.equal(acc.stock, 16);
    assert.equal(await status(admin.updateStaged('Bearer admin', acc.id, { accessoryState: 'Usado', images: ['/uploads/wm-cable.jpg'] })), 200);
    acc = await stagedRow('acc-lot-433');
    assert.equal(acc.product_condition, 'Usado');
    assert.equal(acc.stock, 16, 'Usado no fuerza stock 1');
    assert.equal(await status(admin.updateStaged('Bearer admin', acc.id, { stock: 0 })), 200, 'agotado admitido');
    assert.equal(await status(admin.updateStaged('Bearer admin', acc.id, { stock: -1 })), 400);
    await admin.updateStaged('Bearer admin', acc.id, { stock: 16 });

    // --- 5. Venta suelta del accesorio por 3 unidades.
    for (const cantidad of [0, -2, 2.5, 'x', 17]) {
      assert.equal(await status(admin.markStagedSold('Bearer admin', acc.id, saleBody({ cantidad, salePrice: 60 }))), 400, `cantidad ${cantidad}`);
    }
    assert.equal(await status(admin.markStagedSold('Bearer admin', (await stagedRow('MS-124')).id, saleBody({ cantidad: 2, salePrice: 4000 }))), 400, 'equipos: cantidad solo 1');
    assert.equal((await stagedRow('acc-lot-433')).stock, 16, 'las ventas rechazadas no descuentan');
    assert.equal((await sql("SELECT to_regclass('sold_records') AS t"))[0].t, null, 'ninguna venta rechazada llegó a registrarse');
    const soldLoose: any = await admin.markStagedSold('Bearer admin', acc.id, saleBody({ cantidad: 3, salePrice: 60 }));
    assert.equal(soldLoose.remainingStock, 13);
    acc = await stagedRow('acc-lot-433');
    assert.equal(acc.stock, 13);
    assert.equal(acc.status, 'draft');
    const looseSale = await sale('acc-lot-433');
    assert.equal(looseSale.quantity, 3);
    assert.equal(Number(looseSale.sale_price), 60, 'salePrice = total');
    assert.equal(lastEvent().payload.cantidad, 3);
    assert.equal(lastEvent().payload.amount, 60);
    assert.equal(lastEvent().payload.sku, 'acc-lot-433');
    assert.equal(lastEvent().secret, SECRET);
    // Sin importe explícito: precio unitario por cantidad.
    const soldDefault: any = await admin.markStagedSold('Bearer admin', acc.id, saleBody({ cantidad: 2 }));
    assert.equal(soldDefault.remainingStock, 11);
    assert.equal(lastEvent().payload.amount, 50);
    // Una unidad: sin cantidad en el payload (Servicios asume 1).
    await admin.markStagedSold('Bearer admin', acc.id, saleBody({ salePrice: 25 }));
    assert.equal('cantidad' in lastEvent().payload, false);
    assert.equal((await stagedRow('acc-lot-433')).stock, 10);
    // Se anulan las dos ventas extra para dejar solo la de 3 unidades.
    for (const row of await sql(`SELECT id, product_id FROM sold_records WHERE sku = 'acc-lot-433' AND quantity <> 3`)) {
      await admin.unmarkSold('Bearer admin', row.product_id, { saleId: row.id });
    }
    assert.equal((await stagedRow('acc-lot-433')).stock, 13, 'la anulación restituye la cantidad');

    // --- 6. Snapshots posteriores: restan Σ quantity de ventas no confirmadas.
    await snapshot('s3', 16, []);
    assert.equal((await stagedRow('acc-lot-433')).stock, 13, '16 - 3');
    await snapshot('s4', 16, [String(looseSale.id)]);
    assert.equal((await stagedRow('acc-lot-433')).stock, 16, 'venta confirmada: ya no se resta');
    await snapshot('s5', 16, []);
    assert.equal((await stagedRow('acc-lot-433')).stock, 13);

    // --- 7. Publicar como Usado: conserva 13 y la venta publicada admite cantidad.
    const publishResult: any = await admin.publish('Bearer admin', acc.id, {});
    assert.equal(publishResult.ok, true);
    const product = (await sql(`SELECT * FROM products WHERE sku = 'acc-lot-433'`))[0];
    assert.equal(product.stock, 13, 'publicar no fuerza stock 1');
    assert.equal(product.product_condition, 'Usado');
    assert.equal((await stagedRow('acc-lot-433')).stock, 13);
    assert.equal(await status(admin.markSold('Bearer admin', product.id, saleBody({ cantidad: 14, salePrice: 1 }))), 400);
    assert.equal(await status(admin.markSold('Bearer admin', product.id, saleBody({ cantidad: 0 }))), 400);
    await admin.markSold('Bearer admin', product.id, saleBody({ cantidad: 2, salePrice: 45 }));
    assert.equal((await sql(`SELECT stock FROM products WHERE sku = 'acc-lot-433'`))[0].stock, 11);
    assert.equal((await stagedRow('acc-lot-433')).stock, 11);
    assert.equal(lastEvent().payload.cantidad, 2);
    assert.equal(lastEvent().payload.amount, 45);
    const publishedSale = (await sql(`SELECT * FROM sold_records WHERE quantity = 2`))[0];
    await admin.unmarkSold('Bearer admin', product.id, { saleId: publishedSale.id });
    assert.equal((await sql(`SELECT stock FROM products WHERE sku = 'acc-lot-433'`))[0].stock, 13);
    assert.equal((await stagedRow('acc-lot-433')).stock, 13);
    // Al reabrir una venta publicada la cantidad regresa íntegra.
    await admin.unmarkSold('Bearer admin', product.id, { saleId: looseSale.id });
    assert.equal((await sql(`SELECT stock FROM products WHERE sku = 'acc-lot-433'`))[0].stock, 16);
    // Un snapshot nuevo reemplaza el stock base.
    await snapshot('s6', 9, []);
    assert.equal((await stagedRow('acc-lot-433')).stock, 9);

    // --- 8. Venta del equipo con cable ([433]) y sin cable ([]).
    const withCable: any = await admin.markStagedSold('Bearer admin', ms123, saleBody({ salePrice: 4100, accesoriosStockIds: [433], accesoriosStockRevision: 4 }));
    assert.equal(withCable.ok, true);
    assert.deepEqual([lastEvent().payload.accesoriosStockIds, lastEvent().payload.accesoriosStockRevision, lastEvent().payload.amount, 'cantidad' in lastEvent().payload], [[433], 4, 4100, false]);
    const ms123Event = lastEvent();
    const ms124 = (await stagedRow('MS-124')).id;
    await admin.markStagedSold('Bearer admin', ms124, saleBody({ salePrice: 3900, accesoriosStockIds: [], accesoriosStockRevision: 5 }));
    assert.deepEqual([lastEvent().payload.accesoriosStockIds, lastEvent().payload.accesoriosStockRevision], [[], 5]);
    const ms124Event = lastEvent();
    // Revisión vieja => 409 y no se vende nada.
    await equipo('MS-125', [{ productoId: 433, nombre: 'Cable USB-C' }], 7);
    assert.equal(await status(admin.markStagedSold('Bearer admin', (await stagedRow('MS-125')).id, saleBody({ accesoriosStockIds: [433], accesoriosStockRevision: 6 }))), 409);
    assert.equal((await stagedRow('MS-125')).stock, 1);

    // --- 9. Callback de confirmación con desglose: se guarda aunque difiera de lo enviado.
    const confirmation = {
      accesoriosStockIds: [433],
      desgloseAccesorios: [
        { productoId: 123, nombre: 'MacBook Air', cantidad: 1, ingreso: 4075, costo: 3500, ganancia: 575 },
        { productoId: 433, nombre: 'Cable USB-C', cantidad: 1, ingreso: 25, costo: 12.5, ganancia: 12.5 },
      ],
    };
    const callback = (eventId: string, body: any, secret: string | undefined = SECRET) => admin.updateSaleSyncRemoteStatus(eventId, body, secret);
    const record123 = async () => (await sql('SELECT * FROM sold_records WHERE sku = $1', ['MS-123']))[0];
    assert.equal((await record123()).accesorios_confirmados_at, null);
    assert.equal(await status(callback(ms123Event.eventId, { status: 'confirmed', confirmacionAccesoriosStock: confirmation }, 'incorrecto')), 401);
    const invalid: any[] = [
      { accesoriosStockIds: [433, 433], desgloseAccesorios: [] },
      { accesoriosStockIds: Array.from({ length: 31 }, (_, i) => i + 1), desgloseAccesorios: [] },
      { accesoriosStockIds: ['433'], desgloseAccesorios: [] },
      { accesoriosStockIds: [0], desgloseAccesorios: [] },
      { accesoriosStockIds: [433] },
      { accesoriosStockIds: [433], desgloseAccesorios: Array.from({ length: 31 }, () => ({ productoId: 1, cantidad: 1, ingreso: 1, costo: 1, ganancia: 0 })) },
      { accesoriosStockIds: [433], desgloseAccesorios: [{ productoId: 433, cantidad: 0, ingreso: 1, costo: 1, ganancia: 0 }] },
      { accesoriosStockIds: [433], desgloseAccesorios: [{ productoId: 433.5, cantidad: 1, ingreso: 1, costo: 1, ganancia: 0 }] },
      { accesoriosStockIds: [433], desgloseAccesorios: [{ productoId: 433, cantidad: 1, ingreso: '5', costo: 1, ganancia: 0 }] },
      { accesoriosStockIds: [433], desgloseAccesorios: [{ productoId: 433, cantidad: 1, ingreso: Infinity, costo: 1, ganancia: 0 }] },
      { accesoriosStockIds: [433], desgloseAccesorios: [{ productoId: 433, nombre: 'x'.repeat(121), cantidad: 1, ingreso: 1, costo: 1, ganancia: 0 }] },
      { accesoriosStockIds: [433], desgloseAccesorios: [{ productoId: 433, nombre: 7, cantidad: 1, ingreso: 1, costo: 1, ganancia: 0 }] },
      'texto',
    ];
    for (const bad of invalid) {
      assert.equal(await status(callback(ms123Event.eventId, { status: 'confirmed', confirmacionAccesoriosStock: bad })), 400, JSON.stringify(bad).slice(0, 80));
    }
    assert.equal((await record123()).accesorios_desglose, null, 'una confirmación inválida no escribe nada');
    assert.equal((await sql('SELECT remote_status FROM sale_sync_events WHERE id = $1', [ms123Event.eventId]))[0].remote_status, 'pending_confirmation', 'ni cambia el estado');
    assert.deepEqual(await callback(ms123Event.eventId, { status: 'confirmed', confirmacionAccesoriosStock: confirmation }), { ok: true, status: 'confirmed' });
    let record = await record123();
    assert.deepEqual(record.accesorios_stock_ids, [433]);
    assert.deepEqual(record.accesorios_desglose, confirmation.desgloseAccesorios);
    assert.ok(record.accesorios_confirmados_at, 'fecha de confirmación');
    // Otro callback (Servicios corrigió: ya no se entregó el cable) se guarda aunque el estado sea el mismo.
    const corrected = { accesoriosStockIds: [], desgloseAccesorios: [{ productoId: 123, cantidad: 1, ingreso: 4100, costo: 3500, ganancia: 600 }] };
    await callback(ms123Event.eventId, { status: 'confirmed', confirmacionAccesoriosStock: corrected });
    record = await record123();
    assert.deepEqual(record.accesorios_stock_ids, []);
    assert.deepEqual(record.accesorios_desglose, corrected.desgloseAccesorios);
    // Sin confirmación (o con otro estado) el comportamiento es el de siempre y no borra lo guardado.
    assert.deepEqual(await callback(ms123Event.eventId, { status: 'confirmed' }), { ok: true, status: 'confirmed' });
    assert.deepEqual((await record123()).accesorios_desglose, corrected.desgloseAccesorios);
    assert.deepEqual(await callback(ms124Event.eventId, { status: 'confirmed' }), { ok: true, status: 'confirmed' });
    assert.equal((await sql(`SELECT accesorios_desglose FROM sold_records WHERE sku = 'MS-124'`))[0].accesorios_desglose, null);
    // Transición inválida: 409 y la confirmación no se aplica.
    assert.equal(await status(callback(ms123Event.eventId, { status: 'rejected', confirmacionAccesoriosStock: confirmation })), 409);
    assert.deepEqual((await record123()).accesorios_desglose, corrected.desgloseAccesorios);

    // --- 10. Listado: quantity, ids y desglose (este último solo ADMIN).
    const adminSales: any = await admin.listSales('Bearer admin');
    const row123 = adminSales.items.find((item: any) => item.sku === 'MS-123');
    assert.equal(row123.quantity, 1);
    assert.deepEqual(row123.accesorios_stock_ids, []);
    assert.deepEqual(row123.accesorios_desglose, corrected.desgloseAccesorios);
    assert.equal(row123.customer_phone, '987654321');
    const sellerSales: any = await admin.listSales('Bearer seller');
    const sellerRow = sellerSales.items.find((item: any) => item.sku === 'MS-123');
    assert.equal(sellerRow.quantity, 1);
    assert.deepEqual(sellerRow.accesorios_stock_ids, []);
    assert.equal('accesorios_desglose' in sellerRow, false, 'el desglose lleva costos: solo ADMIN');
    assert.equal('customer_phone' in sellerRow, false);

    // --- 11. Costos del inventario: quien no es admin no ve costoCompraUnitario (ni en notes ni en los accesorios incluidos).
    const stripped: any = withoutCost({ notes: JSON.stringify({ costoCompraUnitario: 12.5, tipo: 'accesorios', valor: { costoTotal: 5 } }), accesorios_stock: [{ productoId: 433, nombre: 'Cable USB-C', costoCompraUnitario: 12.5 }], owner_user_id: null });
    assert.deepEqual(JSON.parse(stripped.notes), { tipo: 'accesorios' });
    assert.deepEqual(stripped.accesorios_stock, [{ productoId: 433, nombre: 'Cable USB-C' }]);

    // --- 11b. Compatibilidad con modelos Apple (Servicios -> notes.servicesModelosCompatibles; edición manual -> notes.modelosCompatibles).
    {
      const IPAD11 = 'iPad Pro 11″ (M4)';
      const IPAD13 = 'iPad Pro 13″ (M4)';
      const full = [IPAD11, IPAD13];
      const withModels = (key: string, stock: number, modelos?: unknown) => send(key, {
        sku: 'acc-lot-433', selected: true, stock, title: 'Cable USB-C', price: 25, costoCompraUnitario: 12.5, accessoryCode: 433,
        productCondition: 'Nuevo', confirmedSales: [], ...(modelos === undefined ? {} : { modelosCompatibles: modelos }),
      });
      const notesOf = async () => JSON.parse((await stagedRow('acc-lot-433')).notes);
      const pub = async () => publicStaged(await stagedRow('acc-lot-433') as any) as any;
      const pendingQty = Number((await sql(`SELECT COALESCE(sum(quantity),0)::int AS n FROM sold_records WHERE sku = 'acc-lot-433'`))[0].n);
      const accId = (await stagedRow('acc-lot-433')).id;
      // Valores inválidos se descartan sin fallar; duplicados sin distinguir mayúsculas.
      await withModels('m1', 10, [` ${IPAD11} `, IPAD13, IPAD11.toLowerCase(), '', '   ', 5, null, 'x'.repeat(121)]);
      let n = await notesOf();
      assert.deepEqual(n.servicesModelosCompatibles, full);
      assert.equal('modelosCompatibles' in n, false, 'el snapshot nunca crea la edición manual');
      assert.equal(n.accessoryCode, 433);
      assert.equal((await stagedRow('acc-lot-433')).stock, 10 - pendingQty);
      let view = await pub();
      assert.deepEqual(view.compatibleModels, full);
      assert.equal('servicesModelosCompatibles' in view.notes || 'modelosCompatibles' in view.notes, false, 'sin notas crudas en la respuesta pública');
      assert.equal(JSON.stringify(view).includes('servicesModelosCompatibles'), false);
      assert.equal((await sql(`SELECT stock FROM products WHERE sku = 'acc-lot-433'`))[0].stock, 10 - pendingQty);
      // Máximo 200 modelos.
      await withModels('m1b', 10, Array.from({ length: 250 }, (_, i) => `Modelo ${i}`));
      assert.equal((await notesOf()).servicesModelosCompatibles.length, 200);
      await withModels('m1c', 10, full);
      // Edición manual: solo 11 en notes.modelosCompatibles; el resto de notes y Servicios intactos.
      assert.equal(await status(admin.updateStaged('Bearer seller', accId, { modelosCompatibles: 'no-array' })), 400);
      assert.equal(await status(admin.updateStaged('Bearer seller', accId, { modelosCompatibles: [` ${IPAD11} `, IPAD11, ''] })), 200, 'un vendedor con permiso puede editarla');
      n = await notesOf();
      assert.deepEqual(n.modelosCompatibles, [IPAD11]);
      assert.deepEqual(n.servicesModelosCompatibles, full);
      assert.equal(n.accessoryCode, 433);
      assert.equal(n.costoCompraUnitario, 12.5, 'el costo no se pierde');
      assert.deepEqual((await pub()).compatibleModels, [IPAD11]);
      // Reenvío del snapshot con stock 9 y la lista completa: conserva la manual y el stock = 9 - pendientes.
      await withModels('m2', 9, full);
      n = await notesOf();
      assert.deepEqual(n.modelosCompatibles, [IPAD11]);
      assert.deepEqual(effectiveCompatibleModels(n), [IPAD11]);
      assert.equal((await stagedRow('acc-lot-433')).stock, 9 - pendingQty);
      assert.deepEqual((await pub()).compatibleModels, [IPAD11]);
      // Snapshot sin el campo: conserva la lista de Servicios (y la manual).
      await withModels('m3', 9);
      n = await notesOf();
      assert.deepEqual(n.servicesModelosCompatibles, full);
      assert.deepEqual(n.modelosCompatibles, [IPAD11]);
      // Snapshot con []: limpia la de Servicios, no la manual.
      await withModels('m4', 9, []);
      n = await notesOf();
      assert.deepEqual(n.servicesModelosCompatibles, []);
      assert.deepEqual(n.modelosCompatibles, [IPAD11]);
      // Manual [] tiene prioridad aunque Servicios traiga modelos; lo público la omite.
      await withModels('m5', 9, full);
      await admin.updateStaged('Bearer admin', accId, { modelosCompatibles: [] });
      n = await notesOf();
      assert.deepEqual([n.modelosCompatibles, n.servicesModelosCompatibles], [[], full]);
      assert.deepEqual(effectiveCompatibleModels(n), []);
      assert.deepEqual((await pub()).compatibleModels, []);
      // null quita la manual: vuelve a regir Servicios.
      await admin.updateStaged('Bearer admin', accId, { modelosCompatibles: null });
      n = await notesOf();
      assert.equal('modelosCompatibles' in n, false);
      assert.deepEqual((await pub()).compatibleModels, full);
      // Un snapshot posterior no recrea la clave manual.
      await withModels('m6', 9, full);
      assert.equal('modelosCompatibles' in (await notesOf()), false);
      // Estado + modelos en una misma edición.
      await admin.updateStaged('Bearer admin', accId, { accessoryState: 'Usado', modelosCompatibles: [IPAD13] });
      assert.deepEqual([(await stagedRow('acc-lot-433')).product_condition, (await notesOf()).modelosCompatibles], ['Usado', [IPAD13]]);
      await admin.updateStaged('Bearer admin', accId, { modelosCompatibles: null });
      // Notas desfasadas enviadas por el navegador no pisan ninguna de las dos listas.
      await admin.updateStaged('Bearer admin', accId, { modelosCompatibles: [IPAD11] });
      await admin.updateStaged('Bearer admin', accId, { notes: JSON.stringify({ ...(await notesOf()), modelosCompatibles: [IPAD13], servicesModelosCompatibles: ['viejo'] }) });
      n = await notesOf();
      assert.deepEqual([n.modelosCompatibles, n.servicesModelosCompatibles], [[IPAD11], full]);
      await admin.updateStaged('Bearer admin', accId, { notes: JSON.stringify({ tipo: 'accesorios' }) });
      n = await notesOf();
      assert.deepEqual([n.modelosCompatibles, n.servicesModelosCompatibles], [[IPAD11], full]);
      await admin.updateStaged('Bearer admin', accId, { modelosCompatibles: null });
      // Claves del snapshot (lotes, costo, código, título de origen): el navegador no puede pisarlas.
      const before = await notesOf();
      await admin.updateStaged('Bearer admin', accId, { notes: JSON.stringify({ ...before, accessoryLotIds: [1], costoCompraUnitario: 1, accessoryCode: 999, accessorySourceTitle: 'viejo' }) });
      n = await notesOf();
      assert.deepEqual([n.accessoryLotIds, n.costoCompraUnitario, n.accessoryCode, n.accessorySourceTitle], [before.accessoryLotIds, before.costoCompraUnitario, before.accessoryCode, before.accessorySourceTitle]);
      // Un vendedor que guarda notas sin costo no lo pierde (acc-* y equipos).
      const { costoCompraUnitario: _c, ...noCost } = before;
      await admin.updateStaged('Bearer seller', accId, { notes: JSON.stringify(noCost) });
      assert.equal((await notesOf()).costoCompraUnitario, 12.5);
      await sql(`UPDATE staged_products SET notes = $1, stock = 1, status = 'draft' WHERE sku = 'MS-123'`, [JSON.stringify({ costoCompraUnitario: 7, valor: { costoTotal: 9 } })]);
      await admin.updateStaged('Bearer seller', (await stagedRow('MS-123')).id, { notes: JSON.stringify({ tipo: 'macbook' }) });
      const unitNotes = JSON.parse((await stagedRow('MS-123')).notes);
      assert.deepEqual([unitNotes.costoCompraUnitario, unitNotes.valor], [7, { costoTotal: 9 }]);
      // Creación: las listas entrantes en notes se ignoran; la manual solo entra por modelosCompatibles.
      const created: any = await admin.createManualStaged('Bearer admin', { category: 'accesorios', title: 'Funda', price: 10, stock: 1, accessoryState: 'Usado', notes: JSON.stringify({ tipo: 'accesorios', modelosCompatibles: ['x'], servicesModelosCompatibles: ['y'] }), modelosCompatibles: [IPAD11] });
      assert.deepEqual(JSON.parse(created.item.notes), { tipo: 'accesorios', modelosCompatibles: [IPAD11] });
      const created2: any = await admin.createManualStaged('Bearer admin', { category: 'accesorios', title: 'Funda 2', price: 10, stock: 1, accessoryState: 'Usado', notes: JSON.stringify({ modelosCompatibles: ['x'], servicesModelosCompatibles: ['y'] }) });
      assert.deepEqual(JSON.parse(created2.item.notes), {});
      // Los equipos no exponen compatibleModels.
      assert.deepEqual((publicStaged(await stagedRow('MS-123') as any) as any).compatibleModels, []);

      // Endpoint proxy del catálogo de modelos.
      const compat = new AccessoryCompatibilityController(auth, new ServicesAccessoriesClient());
      const modelFetch = globalThis.fetch;
      const calls: any[] = [];
      const good = { id: 'ipad-pro-11-m4', family: 'ipad', range: 'iPad Pro', label: IPAD11, screen: '11″', chip: 'M4', year: 2024 };
      (globalThis as any).fetch = async (url: string, init: any) => {
        calls.push({ url: String(url), headers: init.headers, redirect: init.redirect, method: init.method });
        return { ok: true, status: 200, json: async () => [good, { ...good, family: 'tv' }, { ...good, label: '' }, { ...good, year: 'x' }, null, 'x', { ...good, id: 'ipad-pro-13-m4', label: IPAD13, screen: '13″' }] };
      };
      const rows: any = await compat.compatibleModels('Bearer seller');
      assert.deepEqual(rows.map((row: any) => row.label), full, 'filas inválidas descartadas');
      assert.equal(calls[0].url, 'https://servicios.test/integrations/catalog-accessories/compatible-models');
      assert.equal(calls[0].headers['x-sync-secret'], SECRET);
      assert.equal(calls[0].redirect, 'error');
      assert.equal(await status(compat.compatibleModels('')), 401);
      (globalThis as any).fetch = async () => ({ ok: true, status: 200, json: async () => ({ not: 'array' }) });
      assert.equal(await status(compat.compatibleModels('Bearer admin')), 502);
      (globalThis as any).fetch = async () => ({ ok: false, status: 500, json: async () => ({ message: 'interno' }) });
      assert.equal(await status(compat.compatibleModels('Bearer admin')), 502);
      (globalThis as any).fetch = async () => { throw new Error('ECONNREFUSED'); };
      assert.equal(await status(compat.compatibleModels('Bearer admin')), 502);
      // Pantalla/chip vacíos se aceptan; cualquier error de Servicios (400, 404, 409...) sale como 502 genérico.
      (globalThis as any).fetch = async () => ({ ok: true, status: 200, json: async () => [{ ...good, screen: '', chip: '' }] });
      const empties: any = await compat.compatibleModels('Bearer admin');
      assert.deepEqual([empties.length, empties[0].screen, empties[0].chip], [1, '', '']);
      for (const code of [400, 404, 409]) {
        (globalThis as any).fetch = async () => ({ ok: false, status: code, json: async () => ({ message: 'Este equipo no está vinculado a Servicios' }) });
        const failed: any = await compat.compatibleModels('Bearer admin').catch((e) => e);
        assert.equal(failed.status, 502);
        assert.equal(failed.message, 'No se pudo cargar el catálogo de modelos de Servicios');
      }
      (globalThis as any).fetch = modelFetch;
      const savedSecret = process.env.CATALOG_SYNC_SECRET;
      delete process.env.CATALOG_SYNC_SECRET;
      assert.equal(await status(compat.compatibleModels('Bearer admin')), 503, 'sin configuración');
      process.env.CATALOG_SYNC_SECRET = savedSecret;
    }

    // --- 12. Migración aditiva e idempotente (sobre una tabla ya creada por el código).
    const migration = new SoldRecordsQuantity1792454800000();
    const queryRunner: any = { query: async (text: string, params: any[] = []) => (await pg.query(text, params)).rows };
    await migration.up(queryRunner);
    await migration.up(queryRunner);
    assert.equal((await sql(`SELECT quantity FROM sold_records LIMIT 1`))[0].quantity >= 1, true);
    await migration.down(queryRunner);
    await migration.up(queryRunner);
    // Sin tabla de ventas la migración no falla.
    const empty = new PGlite();
    await migration.up({ query: async (text: string) => (await empty.query(text)).rows } as any);
    console.log('accesorios-servicios: OK');
  } finally {
    const restore = (key: string, value: string | undefined) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
    restore('CATALOG_SYNC_SECRET', env.secret);
    restore('MACSO_TEST_DATABASE_URL', env.db);
    restore('SERVICES_SALES_SYNC_URL', env.url);
    (globalThis as any).fetch = env.fetch;
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
