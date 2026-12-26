import 'reflect-metadata';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { CartController } from '../modules/cart/cart.controller';
import { AdminController } from '../modules/catalog-admin/admin.controller';
import { SalesSyncService } from '../modules/catalog-admin/sales-sync.service';
import { MALL_RATES, requestDeliveryCost, requestDeliveryName, saleDeliveryCost } from '../modules/delivery/delivery-cost';
import { PurchaseRequests1744000000000 } from '../migrations/1744000000000-PurchaseRequests';

const P1 = '11111111-1111-4111-8111-111111111111';
const P2 = '22222222-2222-4222-8222-222222222222';
const meeting = { id: 'opt', code: 'punto_medio', name: 'Entrega en punto medio', kind: 'meeting_point', cost: '0.00' };

function calculation() {
  assert.equal(requestDeliveryCost(meeting, 'Jockey Plaza'), 40);
  assert.equal(requestDeliveryCost(meeting, 'real plaza centro civico'), 10);
  assert.equal(requestDeliveryCost(meeting, 'Entrega a domicilio'), 0, 'por calcular');
  assert.equal(requestDeliveryCost({ code: 'shalom', cost: '0' }, 'Jockey Plaza'), 0, 'Shalom no usa tarifas de Lima');
  assert.equal(requestDeliveryCost({ code: 'punto_medio', cost: '15.50' }, 'Jockey Plaza'), 15.5, 'manda el costo configurado');
  assert.deepEqual([saleDeliveryCost(undefined), saleDeliveryCost(''), saleDeliveryCost('25.5'), saleDeliveryCost(0)], [null, null, 25.5, 0]);
  for (const bad of [-1, 'abc', true, 100001]) assert.throws(() => saleDeliveryCost(bad), /entrega/);

  assert.deepEqual(['Jockey Plaza', 'Entrega a domicilio', 'Otro punto', null].map((place) => requestDeliveryName(meeting, place)),
    ['Entrega en centro comercial', 'Entrega a domicilio', meeting.name, meeting.name]);
  // La web y el servidor deben cobrar lo mismo.
  const web = path.resolve(process.cwd(), '../frontend/lib/delivery-options.ts');
  if (fs.existsSync(web)) {
    const listed = [...fs.readFileSync(web, 'utf8').matchAll(/name: "([^"]+)", district: "[^"]+", cost: (\d+)/g)].map((m) => ({ name: m[1], cost: Number(m[2]) }));
    assert.deepEqual(listed, MALL_RATES.map(({ name, cost }) => ({ name, cost })));
  }
}

/** Un pedido con equipos de dos dueños crea dos solicitudes, pero una sola lleva la entrega. */
async function cartRequest() {
  const created: any[] = [];
  const products = [{ id: P1, sku: 'MS-1' }, { id: P2, sku: 'MS-2' }].map((p) => ({ ...p, title: p.sku, stock: 1, price: 1000, status: 'listed', sale_type: 'VENTA_SIMPLE' }));
  const mgr = { query: async () => [{ id: 'c1' }], delete: async () => {} };
  const cart = new CartController(
    { find: async () => products.map((p) => ({ cart_id: 'cart-1', product_id: p.id, qty: 1 })), manager: { query: async () => [], transaction: async (work: any) => work(mgr) } } as any,
    { findBy: async () => products, manager: { query: async () => [] } } as any,
    { findBy: async () => products.map((p) => ({ product_id: p.id })) } as any,
    { findBy: async () => [{ sku: 'MS-1', owner_user_id: 7 }, { sku: 'MS-2', owner_user_id: null }] } as any,
    { listOptions: async () => [meeting], listPoints: async () => [], resolvePointForText: async () => null } as any,
    {
      isReady: async () => true,
      findBySubmission: async () => [],
      createInTransaction: async (_m: any, input: any) => { created.push(input); return { number: `SOL-${created.length}` }; },
    } as any,
  );
  // Un costo enviado desde el navegador se ignora.
  await cart.contactRequest({}, { name: 'Ana', phone: '987654321', deliveryOptionId: 'opt', pointText: 'Larcomar', district: 'Miraflores', deliveryCost: 1 }, 'cart-1');
  assert.deepEqual(created.map((r) => [r.ownerGroup, r.deliveryCost]).sort(), [['7', 0], ['shared', 40]]);
}

async function saleHintAndEdit() {
  const pg = new PGlite();
  const manager: any = { query: async (sql: string, params?: any[]) => (await pg.query(sql, params)).rows };
  await new PurchaseRequests1744000000000().up(manager);
  const insert = async (number: string, cost: number, product: string, hoursAgo: number, kind = 'meeting_point') => {
    const [row] = await manager.query(
      `INSERT INTO purchase_requests (number, customer_name, customer_phone, delivery_option_name, delivery_kind, location_text, delivery_cost, created_at)
       VALUES ($1,'Ana','987654321','Entrega',$4,'Larcomar',$2, now() - $3 * interval '1 hour') RETURNING id`, [number, cost, hoursAgo, kind]);
    await manager.query(`INSERT INTO purchase_request_items (request_id, product_id, title) VALUES ($1,$2,'x')`, [row.id, product]);
  };
  await insert('SOL-1', 40, P1, 5);
  await insert('SOL-2', 0, P2, 2);

  const syncs: any[] = [];
  const tokens: Record<string, any> = { admin: { sub: 1, username: 'a', role: 'ADMIN' }, tienda: { sub: 3, username: 't', role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null } };
  const admin: any = new AdminController(
    { verifyToken: (t: string) => tokens[t] } as any, {} as any, {} as any, { manager, findOne: async () => ({ title: 'x' }) } as any, {} as any, {} as any,
    { syncSaleEdit: async (sale: any) => { syncs.push(sale); return { ok: true }; } } as any,
  );
  admin.purchaseRequests = { isReady: async () => true };

  const found = await admin.saleDelivery('Bearer admin', '+51 987 654 321', P1);
  assert.deepEqual([found.request.number, found.request.cost, found.request.registered, found.rates.length], ['SOL-1', 40, false, MALL_RATES.length], 'primero la solicitud que incluye el equipo');
  assert.equal((await admin.saleDelivery('Bearer admin', '987654321', '')).request.number, 'SOL-2', 'si no, la más reciente');
  assert.equal((await admin.saleDelivery('Bearer admin', '@ana', P1)).request, null);
  const store = await admin.saleDelivery('Bearer tienda', '987654321', P1);
  assert.deepEqual([store.request, store.rates.length], [null, 0], 'una tienda no ve solicitudes ni tarifas de Macsomenos');

  const [sale] = await manager.query(
    `INSERT INTO sold_records (product_id, sku, product_title, sale_price, sold_at, customer_phone, delivery_cost) VALUES ($1,'MS-1','x',2000,'2026-12-01T17:00:00Z','987654321',40) RETURNING id`, [P1]);
  assert.equal((await admin.saleDelivery('Bearer admin', '987654321', P1)).request.registered, true, 'segundo equipo del pedido: no se repite');

  const edit = (body: any) => admin.updateSale('Bearer admin', sale.id, { saleDate: '2026-12-01', salePrice: 2000, ...body });
  await edit({});
  assert.equal(syncs.length, 0, 'sin el campo se conserva y no se reenvía');
  await edit({ deliveryCost: '55' });
  assert.deepEqual([Number(syncs[0].delivery_cost), Number(syncs[0].sale_price)], [55, 2000], 'el precio no cambia');
  await edit({ deliveryCost: '' });
  assert.equal(syncs[1].delivery_cost, null);
  await assert.rejects(() => edit({ deliveryCost: -5 }), /entrega/);
  await pg.close();
}

async function payload() {
  const pg = new PGlite();
  const service = new SalesSyncService({ query: async (sql: string, params?: any[]) => (await pg.query(sql, params)).rows } as any);
  const previous = process.env.SERVICES_SALES_SYNC_URL;
  process.env.SERVICES_SALES_SYNC_URL = 'http://servicios.test/events';
  const sent: any[] = [];
  const realFetch = globalThis.fetch;
  (globalThis as any).fetch = async (_url: string, init: any) => { sent.push(JSON.parse(init.body)); return { ok: true, json: async () => ({ status: 'ok' }) }; };
  try {
    const sale = { id: P1, product_id: P2, sku: 'MS-1', sale_price: '2000.00', sold_at: '2026-12-01T17:00:00Z' };
    await service.enqueueAndDispatch('sale.created', { ...sale, delivery_cost: '40.00' });
    assert.deepEqual([sent[0].amount, sent[0].deliveryCost], [2000, 40]);
    await service.syncSaleEdit({ ...sale, delivery_cost: null });
    assert.deepEqual([sent[1].eventType, sent[1].amount, sent[1].deliveryCost], ['sale.updated', 2000, null]);
    const [stored] = (await pg.query<any>(`SELECT payload FROM sale_sync_events WHERE event_type = 'sale.created'`)).rows;
    assert.equal(stored.payload.deliveryCost, null, 'un reenvío del alta lleva la entrega corregida');
    await service.enqueueAndDispatch('sale.created', { ...sale, id: P2 });
    assert.ok(!('deliveryCost' in sent[2]), 'sin entrega no se envía el campo');
  } finally {
    globalThis.fetch = realFetch;
    if (previous === undefined) delete process.env.SERVICES_SALES_SYNC_URL; else process.env.SERVICES_SALES_SYNC_URL = previous;
    await pg.close();
  }
}

async function main() {
  calculation();
  await cartRequest();
  await saleHintAndEdit();
  await payload();
  console.log('delivery-cost ok');
}

main().catch((error) => { console.error(error); process.exit(1); });
