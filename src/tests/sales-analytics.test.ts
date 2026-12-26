import 'reflect-metadata';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { SalesAnalyticsService } from '../modules/analytics/sales-analytics.service';
import { SalesAnalyticsController } from '../modules/analytics/sales-analytics.controller';
import { AnalyticsController } from '../modules/analytics/analytics.controller';
import { AdminController } from '../modules/catalog-admin/admin.controller';
import { parseRange } from '../modules/analytics/analytics.service';
import { scopeForStaff } from '../utils/sales-scope';
import { SellerSalesAnalytics1792454500000 } from '../migrations/1792454500000-SellerSalesAnalytics';
import { AnalyticsEvents1745000000000 } from '../migrations/1745000000000-AnalyticsEvents';
import { SellerTrafficIndexes1792455300000 } from '../migrations/1792455300000-SellerTrafficIndexes';
import { SELLER_PROFILES_DDL } from '../modules/sellers/seller-profiles.store';

async function main() {
  const pg = new PGlite();
  const query = async (sql: string, values: unknown[] = []) =>
    (await pg.query(sql, values)).rows as any[];
  const db = { query };
  await pg.exec(`CREATE TABLE "User"(id int PRIMARY KEY,username text,role text,can_view_service_inventory boolean);
    CREATE TABLE products(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),sku text UNIQUE,title text,status text DEFAULT 'listed',stock int DEFAULT 1);
    CREATE TABLE staged_products(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),sku text,source_id uuid,title text,category text,notes text,owner_user_id int,status text,stock int,created_at timestamptz DEFAULT now());
    CREATE TABLE catalog_public(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),product_id uuid,images jsonb,is_published boolean,category text,created_at timestamptz DEFAULT now());
    CREATE TABLE sold_records(id uuid PRIMARY KEY DEFAULT gen_random_uuid(),product_id uuid,sku text,product_title text,sale_price numeric,exchange_rate numeric,owner_user_id int,sold_at timestamptz,customer_kind text,sale_place_type text,sale_location text,customer_phone text,quantity int NOT NULL DEFAULT 1);
    CREATE TABLE purchase_requests(id uuid DEFAULT gen_random_uuid(),owner_user_id int,status text,created_at timestamptz);
    INSERT INTO "User" VALUES(7,'Vendedor Ana','VENDEDOR',false),(8,'Vendedor Luis','VENDEDOR',false),(9,'Inventario compartido','VENDEDOR',true),(10,'Ayudante de Ana','VENDEDOR',false);
  `);
  await new SellerSalesAnalytics1792454500000().up({ query } as any);
  for (const sql of SELLER_PROFILES_DDL) await pg.exec(sql);
  await query(`INSERT INTO seller_profiles (user_id, parent_user_id) VALUES (10, 7)`);
  const fixtures = [
    [7, 100, '2026-10-19T12:00:00-05:00', null],
    [7, 200, '2026-10-20T04:59:59.999Z', null],
    [7, 1000, '2026-10-20T05:00:00Z', 4],
    [7, 500, '2026-10-21T04:59:59.999Z', null],
    [7, 9000, '2026-10-21T05:00:00Z', null],
    [8, 8000, '2026-10-20T15:00:00Z', 4],
    [null, 2000, '2026-10-20T15:00:00Z', 4],
  ];
  for (const [owner, amount, date, exchange] of fixtures) {
    await query(
      `INSERT INTO sold_records(sku,product_title,owner_user_id,sale_price,sold_at,exchange_rate,customer_kind,sale_place_type,sale_location,customer_phone)
      VALUES($1,$2,$3,$4,$5,$6,'tranquilo','otro',$7,'SYNTHETIC-NO-PHONE')`,
      [
        `SKU-${owner}`,
        `Modelo ${owner}`,
        owner,
        amount,
        date,
        exchange,
        owner === 7 ? 'OWN_CHANNEL' : 'OTHER_CHANNEL',
      ],
    );
  }
  await pg.exec(`INSERT INTO purchase_requests(owner_user_id,status,created_at) VALUES
    (7,'entregada','2026-10-20T10:00:00-05:00'),(7,'nueva','2026-10-20T11:00:00-05:00'),
    (7,'entregada','2026-10-19T10:00:00-05:00'),(8,'entregada','2026-10-20T10:00:00-05:00');
    INSERT INTO staged_products(sku,title,category,owner_user_id,status,stock,created_at) VALUES
    ('SKU-7','MacBook Pro M4','macbook',7,'published',1,now()-interval '61 days'),
    ('SKU-7-AVAILABLE','MacBook Air M3','macbook',7,'published',1,now()-interval '61 days'),
    ('SKU-7-OLD','MacBook Air M1','macbook',7,'published',1,now()-interval '200 days'),
    ('SKU-7-EMPTY','iPad Air','ipad',7,'published',1,now()-interval '45 days'),
    ('SKU-8','Cable USB-C','accesorios',8,'published',2,now()-interval '31 days');
    INSERT INTO products(sku,title,stock) SELECT sku,title,CASE WHEN sku = 'SKU-7-EMPTY' THEN 0 ELSE stock END FROM staged_products;
    INSERT INTO catalog_public(product_id,is_published) SELECT id,true FROM products;
    UPDATE sold_records SET sku = 'HISTORICAL-M1', product_title = 'MacBook Pro M1' WHERE sale_price = 500;
    UPDATE sold_records SET product_id = (SELECT id FROM products WHERE sku = 'SKU-7-AVAILABLE') WHERE sale_price = 1000;
    UPDATE sold_records SET sku = ' sku-7-old ', sold_at = '2026-04-15' WHERE sale_price = 9000;
    UPDATE sold_records SET quantity = 3 WHERE owner_user_id = 8;
  `);
  const auth = {
    verifyToken: (token: string) => {
      const roles: Record<string, object> = {
        admin: { role: 'ADMIN', sub: 1 },
        seller: { role: 'VENDEDOR', sub: 7 },
        other: { role: 'VENDEDOR', sub: 8 },
        shared: { role: 'VENDEDOR', sub: 9, canViewServiceInventory: true },
        team: { role: 'VENDEDOR', sub: 10, parentUserId: 7 },
      };
      if (!roles[token]) throw new Error('Invalid token');
      return roles[token];
    },
  } as any;
  const service = new SalesAnalyticsService(db as any);
  const controller = new SalesAnalyticsController(auth, service);
  const legacy = new AnalyticsController({} as any, auth, db as any);
  const from = '2026-10-20T05:00:00Z',
    to = '2026-10-21T05:00:00Z';
  const own = scopeForStaff(auth.verifyToken('seller'), 'all');
  assert.deepEqual(own, { owner: 7, all: false, costs: true });
  assert.deepEqual(scopeForStaff(auth.verifyToken('shared'), '7'), {
    owner: null,
    all: false,
    costs: false,
  });
  const summary = await controller.summary('Bearer seller', from, to, '8');
  assert.deepEqual(summary.sales, { current: 2, previous: 2, change: 0 });
  assert.deepEqual(summary.revenue, {
    current: 1500,
    previous: 300,
    change: 400,
  });
  assert.equal(summary.averageTicket.current, 750);
  assert.equal(summary.revenueUsd.current, 250);
  assert.equal(summary.exchangeRateCoverage.sales, 1);
  assert.equal(summary.conversion.current, 50);
  assert.equal(summary.conversion.previous, 100);
  assert.equal(summary.margin, null);
  assert.equal(
    (await controller.summary('Bearer shared', from, to, 'all')).revenue
      .current,
    2000,
  );
  assert.equal(
    (await controller.summary('Bearer admin', from, to, 'all')).revenue.current,
    11500,
  );
  assert.equal(
    (await controller.summary('Bearer admin', from, to, '8')).revenue.current,
    8000,
  );
  const timeline = await controller.timeline(
    'Bearer seller',
    from,
    to,
    'all',
    'day',
  );
  assert.deepEqual(timeline.items, [
    { bucket: '2026-10-20T00:00', sales: 2, revenue: 1500 },
  ]);
  const products = await controller.products('Bearer seller', from, to, '8');
  assert.equal(products.items.length, 1);
  assert.equal(products.items[0].units, 2);
  assert.equal(products.items[0].category, 'macbook');
  assert.equal(products.items[0].model, 'MacBook');
  assert.equal(products.items[0].revenue, 1500);
  const accessories = await controller.products('Bearer other', from, to);
  assert.equal(accessories.items[0].model, 'Accesorios');
  assert.equal(accessories.items[0].units, 3);
  const channels = await controller.channels('Bearer seller', from, to, '8');
  assert.equal(channels.items[0].location, 'OWN_CHANNEL');
  assert.ok(Array.isArray(channels.destinations));
  const stock = await controller.stock('Bearer seller', 'all');
  assert.equal(stock.active, 1);
  assert.equal(stock.over60, 1);
  assert.deepEqual(stock.items.map((item: any) => item.sku), ['SKU-7-AVAILABLE']);
  assert.deepEqual((await controller.stock('Bearer other')).items.map((item: any) => item.sku), ['ACC-SKU-8']);
  for (const payload of [summary, timeline, products, channels, stock]) {
    const encoded = JSON.stringify(payload);
    assert.ok(!encoded.includes('customer_phone'));
    assert.ok(!encoded.includes('SYNTHETIC-NO-PHONE'));
    assert.ok(!encoded.includes('OTHER_CHANNEL'));
  }
  const status = (code: number) => (error: any) => error.getStatus() === code;
  for (const call of [
    () => controller.summary('', from, to),
    () => controller.timeline('', from, to),
    () => controller.products('', from, to),
    () => controller.channels('', from, to),
    () => controller.stock(''),
    () => controller.sellers('', from, to),
  ])
    assert.throws(call, status(401));
  assert.throws(
    () => controller.sellers('Bearer seller', from, to),
    status(403),
  );
  for (const call of [
    () => legacy.overview('Bearer seller'),
    () => legacy.sources('Bearer seller'),
    () => legacy.searches('Bearer seller'),
    () => legacy.funnel('Bearer seller'),
  ])
    assert.throws(call, status(403));

  // Ganancia del vendedor externo: solo con las ventas que tienen costo registrado.
  await pg.exec(`ALTER TABLE sold_records ADD COLUMN cost_amount numeric(14,2) NULL;
    UPDATE sold_records SET cost_amount = 600 WHERE owner_user_id = 7 AND sale_price = 1000;
    UPDATE sold_records SET cost_amount = 50 WHERE owner_user_id IS NULL;`);
  const withMargin: any = await controller.summary('Bearer seller', from, to);
  assert.deepEqual(withMargin.margin.profit.current, 400);
  assert.equal(withMargin.margin.cost, 600);
  assert.deepEqual(withMargin.margin.coverage, { sales: 1, total: 2 });
  assert.equal((await controller.summary('Bearer admin', from, to, 'macsomenos')).margin, null);
  // El ayudante está vinculado a la tienda: ve su ganancia. El admin no ve la ganancia de otra tienda.
  assert.equal(((await controller.summary('Bearer team', from, to)) as any).margin.profit.current, 400);
  assert.equal((await controller.summary('Bearer admin', from, to, '7')).margin, null);
  // El admin solo consulta tiendas: ni cuentas afiliadas ni ayudantes.
  await assert.rejects(() => controller.summary('Bearer admin', from, to, '9'), /Tienda no válida/);
  await assert.rejects(() => controller.summary('Bearer admin', from, to, '10'), /Tienda no válida/);
  assert.deepEqual((await controller.sellers('Bearer admin', from, to)).items.map((item: any) => item.owner_id).sort(), [7, 8]);
  assert.equal((await controller.summary('Bearer admin', from, to, 'all')).margin, null);

  // Visitas a los productos del vendedor externo.
  await new AnalyticsEvents1745000000000().up({ query } as any);
  await new SellerTrafficIndexes1792455300000().up({ query } as any);
  await pg.exec(`ALTER TABLE catalog_public ADD COLUMN slug text;`);
  const [p7] = await query(`SELECT id FROM products WHERE sku = 'SKU-7'`);
  const [p8] = await query(`SELECT id FROM products WHERE sku = 'SKU-8'`);
  const event = (type: string, at: string, extra: Record<string, unknown> = {}) =>
    query(
      `INSERT INTO analytics_events(event_type, occurred_at, session_id, path, product_id, source, referrer_host)
       VALUES($1,$2,$3,$4,$5,$6,$7)`,
      [type, at, extra.session ?? null, extra.path ?? null, extra.product ?? null, extra.source ?? null, extra.referrer ?? null],
    );
  // Sesión con consentimiento: entró por Facebook a la portada y luego vio el producto.
  await event('page_view', '2026-10-20T15:00:00Z', { session: 's1', path: '/', source: 'social', referrer: 'facebook.com' });
  await event('view_product', '2026-10-20T15:05:00Z', { session: 's1', path: '/product/m7', product: p7.id });
  await event('click_whatsapp', '2026-10-20T15:06:00Z', { session: 's1', path: '/product/m7', product: p7.id });
  // Anónimo que entró desde Google directamente al producto.
  await event('page_view', '2026-10-20T16:00:00Z', { path: '/product/m7', source: 'search', referrer: 'google.com' });
  await event('view_product', '2026-10-20T16:00:02Z', { path: '/product/m7', product: p7.id });
  // Anónimo sin entrada registrada en el producto: sin datos de procedencia.
  await event('view_product', '2026-10-20T18:00:00Z', { path: '/product/m7', product: p7.id });
  // Fuera del periodo (cuenta para la última visita, no para el total) y producto de otro vendedor.
  await event('view_product', '2026-10-25T18:00:00Z', { path: '/product/m7', product: p7.id });
  await event('view_product', '2026-10-20T15:10:00Z', { session: 's1', path: '/product/m8', product: p8.id });

  const traffic: any = await legacy.sellerTraffic('Bearer seller', from, to);
  assert.equal(traffic.totals.views.current, 3);
  assert.equal(traffic.totals.interest, 1);
  assert.deepEqual(traffic.items.filter((item: any) => item.views > 0).map((item: any) => item.sku), ['SKU-7']);
  assert.equal(traffic.items[0].views, 3);
  assert.equal(new Date(traffic.items[0].last_view).toISOString(), '2026-10-25T18:00:00.000Z');
  assert.equal(traffic.items[0].top_source, 'search'); // empate 1-1: orden alfabético estable
  assert.deepEqual(
    Object.fromEntries(traffic.sources.map((row: any) => [row.source, row.views])),
    { social: 1, search: 1, unknown: 1 },
  );
  assert.deepEqual(traffic.referrers.map((row: any) => row.referrer_host).sort(), ['facebook.com', 'google.com']);
  assert.equal(traffic.attributedShare, 66.7);
  const otherTraffic: any = await legacy.sellerTraffic('Bearer other', from, to, '7');
  assert.deepEqual(otherTraffic.items.map((item: any) => [item.sku, item.views]), [['SKU-8', 1]]);
  assert.throws(() => legacy.sellerTraffic('Bearer shared', from, to), status(403));
  assert.equal(((await legacy.sellerTraffic('Bearer team', from, to)) as any).totals.views.current, 3);
  await assert.rejects(() => legacy.sellerTraffic('Bearer admin', from, to, '10'), /Tienda no válida/);
  assert.throws(() => legacy.sellerTraffic('Bearer seller', '2025-01-01T00:00:00Z', to), /un año/);
  assert.throws(() => legacy.sellerTraffic('Bearer admin', from, to), status(400));
  assert.equal(((await legacy.sellerTraffic('Bearer admin', from, to, '7')) as any).totals.views.current, 3);
  const sellers = await controller.sellers('Bearer admin', from, to);
  assert.equal(sellers.items.length, 2);
  assert.deepEqual(sellers.items.map((item: any) => item.active), [1, 1]);
  assert.equal(
    (sellers.items.find((item: any) => item.owner_id === 7) as any).revenue,
    1500,
  );
  let salesParams: unknown[] = [];
  const adminManager = {
    query: async (sql: string, parameters: unknown[] = []) => {
      // Tienda válida (el admin solo consulta vendedores externos).
      if (sql.includes('FROM "User" u')) return parameters[0] === 8 ? [{ ok: 1 }] : [];
      if (sql.includes('FROM sold_records sr')) {
        salesParams = parameters;
        return [
          {
            id: 'test-sale',
            customer_phone: 'SYNTHETIC',
            owner_user_id: parameters[0],
          },
        ];
      }
      return [];
    },
  };
  const adminController = new AdminController(
    auth,
    {} as any,
    {} as any,
    { manager: adminManager } as any,
    {} as any,
    {} as any,
    { ensureTable: async () => {} } as any,
  );
  const sellerSales = await adminController.listSales('Bearer seller', 'all');
  assert.equal(salesParams[0], 7);
  assert.equal(salesParams[2], false);
  assert.ok(!JSON.stringify(sellerSales).includes('customer_phone'));
  await adminController.listSales('Bearer admin', '8');
  assert.equal(salesParams[0], 8);
  await adminController.listSales('Bearer admin', 'all');
  assert.equal(salesParams[2], true);
  await query(
    `INSERT INTO sold_records(sku,product_title,sale_price,owner_user_id,sold_at,customer_kind,sale_place_type)
    SELECT 'PERF-'||n,'Modelo sintético',100,7,$1::timestamptz+(n%80000)*interval '1 second','tranquilo','almacen' FROM generate_series(1,5000)n`,
    [from],
  );
  const range = parseRange(from, to, 'day');
  const endpoints = {
    summary: () => service.summary(range, own),
    timeline: () => service.timeline(range, own),
    products: () => service.products(range, own),
    channels: () => service.channels(range, own),
    stock: () => service.stock(own),
    sellers: () => service.sellers(range),
  };
  const timings: Record<string, { medianMs: number; maxMs: number }> = {};
  for (const [name, call] of Object.entries(endpoints)) {
    await call();
    const samples: number[] = [];
    for (let repeat = 0; repeat < 5; repeat++) {
      const start = performance.now();
      await call();
      samples.push(performance.now() - start);
    }
    const sorted = [...samples].sort((a, b) => a - b);
    timings[name] = {
      medianMs: Number(sorted[2].toFixed(2)),
      maxMs: Number(Math.max(...samples).toFixed(2)),
    };
    assert.ok(
      timings[name].maxMs < 300,
      `${name} must take <300 ms: ${JSON.stringify(timings[name])}`,
    );
  }
  const folder = path.resolve(
    __dirname,
    '../../../docs/evidencias/ventas-vendedores-2026-10-20',
  );
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    path.join(folder, 'sales-performance.json'),
    JSON.stringify(
      {
        engine: 'PGlite',
        sales: 5007,
        timings,
        range: { from, to },
        timezone: 'America/Lima',
      },
      null,
      2,
    ),
  );
  await new SellerSalesAnalytics1792454500000().down({ query } as any);
  await pg.close();
  console.log('sales-analytics.test.ts ok', JSON.stringify(timings));
}
main().catch((error) => {
  console.error(error);
  process.exit(1);
});
