import { commercialSku } from '../utils/accessory-sku';
import { strict as assert } from 'assert';
import { canTransition, TRANSITIONS } from '../modules/purchase-requests/request-status';
import { PurchaseRequestsService } from '../modules/purchase-requests/purchase-requests.service';
import { CartController } from '../modules/cart/cart.controller';
import { AdminController } from '../modules/catalog-admin/admin.controller';
import { PGlite } from '@electric-sql/pglite';
import { DataSource } from 'typeorm';

// Base de datos simulada: responde según el SQL recibido.
function fakeDb(state: { request: any; items?: any[]; products?: any[]; reserved?: any[] }) {
  const log: string[] = [];
  const query = async (sql: string, params: any[] = []) => {
    log.push(sql.replace(/\s+/g, ' ').trim().slice(0, 60));
    if (/to_regclass/.test(sql)) return [{ name: 'purchase_requests' }];
    if (/FROM purchase_requests pr LEFT JOIN delivery_points/.test(sql)) return state.request ? [{ ...state.request }] : [];
    if (/FROM purchase_request_items/.test(sql)) return state.items || [];
    if (/FROM purchase_request_events/.test(sql)) return [];
    if (/FROM stock_reservations WHERE request_id/.test(sql)) return [];
    if (/^\s*UPDATE purchase_requests/.test(sql)) {
      if (state.request.status !== params[1]) return [[], 0];
      state.request.status = params[2];
      return [[{ id: state.request.id }], 1];
    }
    if (/FROM products WHERE id = ANY/.test(sql)) return state.products || [];
    if (/FROM stock_reservations\s+WHERE product_id = ANY/.test(sql)) return state.reserved || [];
    return [];
  };
  const db: any = { query, transaction: async (fn: any) => fn({ query }) };
  return { db, log };
}

const admin = { sub: 1, username: 'admin', role: 'ADMIN', canViewServiceInventory: false };
const sellerA = { sub: 7, username: 'vendedorA', role: 'VENDEDOR', canViewServiceInventory: false };
const baseRequest = { id: '11111111-1111-1111-1111-111111111111', status: 'nueva', owner_user_id: null };

(async () => {
  // Transiciones: nunca se llega a pagada/entregada desde «nueva» directamente.
  assert.equal(canTransition('nueva', 'confirmada'), true);
  assert.equal(canTransition('nueva', 'pagada'), false);
  assert.equal(canTransition('nueva', 'entregada'), false);
  assert.equal(canTransition('entregada', 'cancelada'), false);
  assert.deepEqual(TRANSITIONS.cancelada, []);

  // Cambio válido con historial
  {
    const { db, log } = fakeDb({ request: { ...baseRequest } });
    const service = new PurchaseRequestsService(db);
    await service.changeStatus(admin as any, baseRequest.id, { to: 'confirmada' });
    assert.ok(log.some((line) => line.startsWith('INSERT INTO purchase_request_events')), 'registra el historial');
  }

  // Transición no permitida
  {
    const { db } = fakeDb({ request: { ...baseRequest } });
    await assert.rejects(() => new PurchaseRequestsService(db).changeStatus(admin as any, baseRequest.id, { to: 'pagada', paymentMethod: 'yape' }), /No se puede pasar/);
  }

  // Pagada exige método de pago; cancelada exige motivo
  {
    const { db } = fakeDb({ request: { ...baseRequest, status: 'confirmada' } });
    const service = new PurchaseRequestsService(db);
    await assert.rejects(() => service.changeStatus(admin as any, baseRequest.id, { to: 'pagada' }), /método de pago/);
    await assert.rejects(() => service.changeStatus(admin as any, baseRequest.id, { to: 'cancelada' }), /motivo/);
  }

  // Otro usuario cambió el estado mientras tanto
  {
    const { db } = fakeDb({ request: { ...baseRequest } });
    await assert.rejects(() => new PurchaseRequestsService(db).changeStatus(admin as any, baseRequest.id, { to: 'confirmada', expectedStatus: 'pendiente_confirmacion' }), /cambió/);
  }

  // Aislamiento: un vendedor independiente no ve ni cambia solicitudes de Macsomenos ni de otro vendedor
  {
    const { db } = fakeDb({ request: { ...baseRequest, owner_user_id: null } });
    await assert.rejects(() => new PurchaseRequestsService(db).detail(sellerA as any, baseRequest.id));
    const other = fakeDb({ request: { ...baseRequest, owner_user_id: 99 } });
    await assert.rejects(() => new PurchaseRequestsService(other.db).changeStatus(sellerA as any, baseRequest.id, { to: 'confirmada' }));
    const own = fakeDb({ request: { ...baseRequest, owner_user_id: 7 } });
    await new PurchaseRequestsService(own.db).changeStatus(sellerA as any, baseRequest.id, { to: 'confirmada' });
  }

  // Reserva: no permite reservar más unidades de las libres
  {
    const { db } = fakeDb({
      request: { ...baseRequest, status: 'confirmada' },
      items: [{ product_id: 'p1', qty: 2, title: 'iPhone' }],
      products: [{ id: 'p1', title: 'iPhone 15', stock: 3, status: 'listed' }],
      reserved: [{ product_id: 'p1', qty: 2 }],
    });
    await assert.rejects(() => new PurchaseRequestsService(db).changeStatus(admin as any, baseRequest.id, { to: 'reservada' }), /Stock insuficiente/);
  }
  {
    const { db, log } = fakeDb({
      request: { ...baseRequest, status: 'confirmada' },
      items: [{ product_id: 'p1', qty: 1, title: 'iPhone' }],
      products: [{ id: 'p1', title: 'iPhone 15', stock: 3, status: 'listed' }],
      reserved: [{ product_id: 'p1', qty: 2 }],
    });
    await new PurchaseRequestsService(db).changeStatus(admin as any, baseRequest.id, { to: 'reservada' });
    assert.ok(log.some((line) => line.startsWith('INSERT INTO stock_reservations')));
    assert.ok(log.some((line) => /FOR UPDATE/.test(line) || line.startsWith('SELECT id, title, stock')), 'bloquea las filas de producto');
  }

  // Carrito: un segundo envío con la misma clave devuelve los números ya creados (sin duplicar)
  {
    let created = 0;
    const cart = new CartController(
      { find: async () => [], manager: { transaction: async () => { created += 1; } } } as any,
      {} as any,
      {} as any,
      {} as any,
      undefined,
      {
        isReady: async () => true,
        findBySubmission: async () => [{ id: 'r1', number: 'SOL-000010', contact_request_id: 'c1' }],
      } as any,
    );
    const result: any = await cart.contactRequest({ session: {} }, { cartId: 'cart-1', name: 'Ana', phone: '987654321', submissionKey: 'abc-12345-xyz', locationScope: 'almacen' }, '');
    assert.equal(result.idempotent, true);
    assert.deepEqual(result.numbers, ['SOL-000010']);
    assert.equal(created, 0);
  }

  // Carrito: falta un dato → error claro, sin escribir nada
  {
    const cart = new CartController({ find: async () => [] } as any, {} as any, {} as any, {} as any);
    await assert.rejects(() => cart.contactRequest({ session: {} }, { cartId: 'c', name: '', phone: '987654321', locationScope: 'almacen' }, ''), /nombre/);
    await assert.rejects(() => cart.contactRequest({ session: {} }, { cartId: 'c', name: 'Ana', phone: '12', locationScope: 'almacen' }, ''), /WhatsApp/);
    await assert.rejects(() => cart.contactRequest({ session: {} }, { cartId: 'c', name: 'Ana', phone: '987654321', locationScope: 'otro' }, ''), /entrega/);
    await assert.rejects(() => cart.contactRequest({ session: {} }, { cartId: 'c', name: 'Ana', phone: '987654321', locationScope: 'shalom' }, ''), /lugar de entrega/);
    // El modo de respaldo admite Shalom con destino; llega a validar el carrito.
    await assert.rejects(() => cart.contactRequest({ session: {} }, { cartId: 'c', name: 'Ana', phone: '987654321', locationScope: 'shalom', locationValue: 'Arequipa, Cerro Colorado' }, ''), /carrito está vacío/);
  }

  // Accesorios: la solicitud y su búsqueda usan el código comercial, también las ya guardadas con el lote.
  {
    const pg = new PGlite();
    try {
      await pg.exec(`CREATE TABLE delivery_points (id uuid, name text);
        CREATE TABLE purchase_requests (id uuid, number text, status text, owner_user_id int, customer_name text, customer_phone text, delivery_point_id uuid, created_at timestamptz DEFAULT now());
        CREATE TABLE purchase_request_items (request_id uuid, sku text, title text, qty int, color text);
        CREATE TABLE purchase_request_events (request_id uuid, created_at timestamptz);
        CREATE TABLE stock_reservations (request_id uuid, created_at timestamptz, released_at timestamptz, expires_at timestamptz);
        CREATE TABLE staged_products (sku text, category text, notes text);
        INSERT INTO purchase_requests (id, number, status, customer_name, customer_phone) VALUES ('${baseRequest.id}', 'SOL-1', 'nueva', 'Ana', '987');
        INSERT INTO purchase_request_items VALUES ('${baseRequest.id}', 'acc-lot-509', 'Cable', 1, NULL), ('${baseRequest.id}', 'MS-20', 'MacBook', 1, NULL);
        INSERT INTO staged_products VALUES ('acc-lot-509', 'accesorios', '{"accessoryCode":16}');`);
      const service = new PurchaseRequestsService({ query: async (sql: string, values?: unknown[]) => (await pg.query(sql, values)).rows } as unknown as DataSource);
      assert.deepEqual((await service.detail(admin as any, baseRequest.id)).items.map((i: any) => i.sku), ['ACC-16', 'MS-20']);
      for (const [q, total] of [['ACC-16', 1], ['acc 16', 1], ['MS-20', 1], ['ACC-17', 0]] as const) {
        assert.equal((await service.list(admin as any, { q })).total, total, q);
      }
    } finally { await pg.close(); }
    assert.equal(commercialSku({ sku: 'acc-lot-509', category: 'accesorios', notes: '{"accessoryCode":16}' }), 'ACC-16');
    assert.equal(commercialSku({ sku: 'MS-20', category: 'macbook', notes: '{}' }), 'MS-20');
  }

  // Alertas del panel: filtra cancelaciones ya guardadas y conserva avisos activos y antiguos.
  {
    const pg = new PGlite();
    try {
      const db = { query: async (sql: string, values?: unknown[]) => (await pg.query(sql, values)).rows };
      const alerts = new AdminController(
        { verifyToken: () => admin } as any, {} as any, {} as any,
        { manager: db } as any, {} as any, {} as any, undefined,
        new PurchaseRequestsService(db as unknown as DataSource),
      );
      assert.deepEqual((await alerts.listContactRequests('Bearer test')).items, []);
      await pg.exec(`
        INSERT INTO contact_requests (cart_id, product_title, customer_name, customer_phone, location_scope, location_value, owner_user_id)
        VALUES ('cancelada', 'Producto', 'Prueba', '999999999', 'almacen', '', NULL),
               ('activa', 'Producto', 'Prueba', '999999999', 'almacen', '', NULL),
               ('antigua', 'Producto', 'Prueba', '999999999', 'almacen', '', NULL),
               ('otro-vendedor', 'Producto', 'Prueba', '999999999', 'almacen', '', 7);
        CREATE TABLE purchase_requests (contact_request_id uuid, owner_user_id integer, status text);
        INSERT INTO purchase_requests (contact_request_id, owner_user_id, status)
        SELECT id, owner_user_id, CASE WHEN cart_id = 'cancelada' THEN 'cancelada' ELSE 'nueva' END
        FROM contact_requests WHERE cart_id IN ('cancelada', 'activa');
      `);
      const ids = async () => (await alerts.listContactRequests('Bearer test')).items.map((row: any) => row.cart_id).sort();
      assert.deepEqual(await ids(), ['activa', 'antigua']);
      await pg.exec("UPDATE purchase_requests SET status = 'cancelada'");
      assert.deepEqual(await ids(), ['antigua']);
    } finally {
      await pg.close();
    }
  }

  console.log('purchase-requests.test.ts ok');
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
