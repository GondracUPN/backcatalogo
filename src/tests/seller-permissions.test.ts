import 'reflect-metadata';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { AdminController } from '../modules/catalog-admin/admin.controller';
import { SELLER_PROFILES_DDL } from '../modules/sellers/seller-profiles.store';
import { saleCostAmount } from '../modules/sellers/seller-cost';
import { canSeeCostsOf } from '../utils/sales-scope';

// Controlador real con repositorios en memoria y SQL auxiliar sobre PGlite.
async function main() {
  const pg = new PGlite();
  const query = async (sql: string, params: any[] = []) => (await pg.query(sql, params)).rows;
  await pg.exec(`CREATE TABLE staged_products (id uuid PRIMARY KEY, sku text); CREATE TABLE products (id uuid PRIMARY KEY, sku text); CREATE TABLE cart_items (id uuid PRIMARY KEY);`);
  for (const sql of SELLER_PROFILES_DDL) await pg.exec(sql);
  await query(`INSERT INTO seller_profiles (user_id, sku_prefix) VALUES (3, 'JP')`);
  await query(`INSERT INTO seller_profiles (user_id, parent_user_id) VALUES (4, 3)`);
  await query(`INSERT INTO staged_products (id, sku) VALUES ('99999999-9999-4999-8999-999999999999', 'JP-12')`);

  const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
  const staged: any[] = [
    { id: id(1), sku: 'MS-1', title: 'iPhone Macsomenos', status: 'draft', category: 'iphone', owner_user_id: null },
    { id: id(2), sku: 'JP-1', title: 'iPhone del externo', status: 'draft', category: 'iphone', owner_user_id: 3 },
    { id: id(3), sku: 'MS-3', title: 'Mac publicado', status: 'published', category: 'macbook', owner_user_id: null },
    { id: id(4), sku: 'JP-2', title: 'Mac publicado del externo', status: 'published', category: 'macbook', owner_user_id: 3 },
    { id: id(5), sku: 'MS-5', title: 'Borrador para el admin', status: 'draft', category: 'iphone', owner_user_id: null },
    { id: id(6), sku: 'MS-6', title: 'Preventa Macsomenos', status: 'published', category: 'iphone', owner_user_id: null, sale_type: 'PREVENTA' },
    { id: id(7), sku: 'JP-7', title: 'Unidad del externo', status: 'draft', category: 'iphone', owner_user_id: 3, sale_type: 'VENTA_SIMPLE' },
    { id: id(8), sku: 'JP-8', title: 'Mac publicado', status: 'draft', category: 'macbook', owner_user_id: 3 },
  ];
  const products: any[] = [
    { id: id(13), sku: 'MS-3', title: 'Mac publicado' },
    { id: id(14), sku: 'JP-2', title: 'Mac publicado del externo' },
    { id: id(16), sku: 'MS-6', title: 'Preventa Macsomenos', sale_type: 'PREVENTA' },
  ];
  const published = new Map<string, boolean>([[id(13), true], [id(14), true], [id(16), true]]);
  const match = (row: any, where: any) => Object.entries(where || {}).every(([key, value]) => row[key] === value);
  const manager: any = { query };
  const stagedRepo: any = {
    findOne: async ({ where }: any) => staged.find((row) => match(row, where)) || null,
    find: async ({ where }: any) => staged.filter((row) => match(row, where)),
    update: async (where: any, patch: any) => staged.filter((row) => match(row, where)).forEach((row) => Object.assign(row, patch)),
    delete: async (where: any) => { const index = staged.findIndex((row) => match(row, where)); if (index >= 0) staged.splice(index, 1); },
    create: (row: any) => row,
    save: async (row: any) => { const saved = { ...row, id: id(50 + staged.length) }; staged.push(saved); return saved; },
    manager,
  };
  const productRepo: any = { findOne: async ({ where }: any) => products.find((row) => match(row, where)) || null, manager };
  const publicRepo: any = { findOne: async ({ where }: any) => (published.has(where.product_id) ? { product_id: where.product_id, is_published: published.get(where.product_id) } : null), update: async ({ product_id }: any, patch: any) => published.set(product_id, patch.is_published), manager };
  const tokens: Record<string, any> = {
    admin: { sub: 1, username: 'admin', role: 'ADMIN', canViewServiceInventory: false, parentUserId: null },
    afiliado: { sub: 2, username: 'afiliado', role: 'VENDEDOR', canViewServiceInventory: true, parentUserId: null },
    externo: { sub: 3, username: 'externo', role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null },
    ayudante: { sub: 4, username: 'ayudante', role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: 3 },
    otro: { sub: 5, username: 'otro', role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null },
  };
  const auth: any = { verifyToken: (token: string) => { if (!tokens[token]) throw new Error('bad'); return tokens[token]; } };
  const controller = new AdminController(auth, stagedRepo, publicRepo, productRepo, {} as any, {} as any, {} as any, {} as any);
  const as = (who: string) => `Bearer ${who}`;
  const exists = (stagedId: string) => staged.some((row) => row.id === stagedId);

  // Afiliado: no borra; queda una solicitud para el admin.
  const requested: any = await controller.deleteStaged(as('afiliado'), id(1), { reason: 'duplicado' });
  assert.deepEqual([requested.requested, requested.approver, exists(id(1))], [true, 'admin', true]);
  assert.equal(((await controller.deleteStaged(as('afiliado'), id(1))) as any).alreadyRequested, true);
  // El afiliado no toca productos de un vendedor externo.
  await assert.rejects(() => controller.deleteStaged(as('afiliado'), id(2)), /Forbidden/);
  // Despublicar como afiliado también es solicitud; el producto sigue publicado.
  const unpublishRequest: any = await controller.unpublishOne(as('afiliado'), id(13));
  assert.deepEqual([unpublishRequest.requested, published.get(id(13))], [true, true]);

  // Cuenta de equipo: solicita a su vendedor; el vendedor externo borra lo suyo directamente.
  const teamRequest: any = await controller.deleteStaged(as('ayudante'), id(2));
  assert.deepEqual([teamRequest.requested, teamRequest.approver, exists(id(2))], [true, 'seller', true]);
  await assert.rejects(() => controller.deleteStaged(as('ayudante'), id(5)), /Forbidden/);
  await assert.rejects(() => controller.deleteStaged(as('otro'), id(2)), /Forbidden/);
  await assert.rejects(() => controller.unpublishOne(as('otro'), id(14)), /Forbidden/);
  assert.deepEqual(await controller.unpublishOne(as('externo'), id(14)), { ok: true });
  assert.equal(published.get(id(14)), false);
  await assert.rejects(() => controller.unpublishOne(as('externo'), id(13)), /Forbidden/);

  // Aprobaciones: cada quien ve y aprueba solo su ámbito.
  const adminQueue = (await controller.listDeleteRequestsForApprover(as('admin'))).items;
  assert.deepEqual(adminQueue.map((row: any) => row.action).sort(), ['delete', 'unpublish']);
  const sellerQueue = (await controller.listDeleteRequestsForApprover(as('externo'))).items;
  assert.deepEqual(sellerQueue.map((row: any) => row.staged_id), [id(2)]);
  await assert.rejects(() => controller.listDeleteRequestsForApprover(as('afiliado')), /Solo el administrador o el vendedor dueño/);
  await assert.rejects(() => controller.listDeleteRequestsForApprover(as('ayudante')), /Solo el administrador o el vendedor dueño/);
  const adminDelete = adminQueue.find((row: any) => row.action === 'delete');
  await assert.rejects(() => controller.approveDeleteRequest(as('externo'), adminDelete.id), /no encontrada/);
  assert.deepEqual(await controller.approveDeleteRequest(as('admin'), adminDelete.id), { ok: true });
  assert.equal(exists(id(1)), false);
  await assert.rejects(() => controller.approveDeleteRequest(as('admin'), adminDelete.id), /ya fue resuelta/);
  const adminUnpublish = adminQueue.find((row: any) => row.action === 'unpublish');
  assert.deepEqual(await controller.rejectDeleteRequest(as('admin'), adminUnpublish.id), { ok: true });
  assert.equal(published.get(id(13)), true);
  assert.deepEqual(await controller.approveDeleteRequest(as('externo'), sellerQueue[0].id), { ok: true });
  assert.equal(exists(id(2)), false);
  // El admin borra directamente.
  assert.deepEqual(await controller.deleteStaged(as('admin'), id(5)), { ok: true });

  // SKU: el vendedor externo y su equipo crean con su código; el siguiente número libre o el que pongan.
  const create = async (who: string, sku?: string) => ((await controller.createManualStaged(as(who), { title: 'iPhone 13', sale_type: 'VENTA_SIMPLE', category: 'iphone', sku })) as any).item;
  assert.equal((await create('externo')).sku, 'JP-13');
  assert.equal((await create('externo', 'jp-200')).sku, 'JP-200');
  assert.equal((await create('ayudante', '77')).sku, 'JP-77');
  await assert.rejects(() => create('ayudante', '77'), /SKU ya existe/);
  const afiliadoSku = (await create('afiliado')).sku;
  assert.match(afiliadoSku, /^MS-/);
  assert.equal((await create('ayudante')).owner_user_id, 3); // el producto es del vendedor, no de la cuenta del equipo

  // Aprobar un despublicar revalida el estado: una unidad vendida mientras esperaba no vuelve al inventario.
  assert.equal(((await controller.unpublishOne(as('afiliado'), id(13))) as any).requested, true);
  const pendingUnpublish = (await controller.listDeleteRequestsForApprover(as('admin'))).items.find((row: any) => row.action === 'unpublish');
  staged.find((row) => row.id === id(3))!.status = 'sold';
  await assert.rejects(() => controller.approveDeleteRequest(as('admin'), pendingUnpublish.id), /ya no está publicado/);
  assert.deepEqual([staged.find((row) => row.id === id(3))!.status, published.get(id(13))], ['sold', true]);
  // La solicitud sigue pendiente y se puede rechazar.
  assert.deepEqual(await controller.rejectDeleteRequest(as('admin'), pendingUnpublish.id), { ok: true });
  staged.find((row) => row.id === id(3))!.status = 'published';
  // Un vendedor no despublica algo que ya no está publicado.
  staged.find((row) => row.id === id(4))!.status = 'sold';
  published.set(id(14), true);
  await assert.rejects(() => controller.unpublishOne(as('externo'), id(14)), /ya no está publicado/);
  staged.find((row) => row.id === id(4))!.status = 'draft';

  // Reemplazar preventa: solo dentro del propio inventario.
  await assert.rejects(() => controller.replacePreventa(as('externo'), id(16), { stagedId: id(7) }), /Forbidden/);
  await assert.rejects(() => controller.replacePreventa(as('afiliado'), id(16), { stagedId: id(7) }), /Forbidden/);
  await assert.rejects(() => controller.replacePreventa(as('admin'), id(16), { stagedId: id(7) }), /otro inventario/);

  // Vender desde el catálogo: una unidad de otro dueño con el mismo título no entra en el grupo.
  await assert.rejects(() => controller.markSold(as('admin'), id(13), { stagedId: id(8), saleDate: '2026-12-01' }), /ya no pertenece/);
  await assert.rejects(() => controller.markSold(as('afiliado'), id(13), { stagedId: id(8), saleDate: '2026-12-01' }), /ya no pertenece/);
  await assert.rejects(() => controller.markSold(as('externo'), id(13), { stagedId: id(8), saleDate: '2026-12-01' }), /Forbidden/);

  // Precio de costo: solo la tienda dueña (el vendedor o su equipo); se guarda en las notas y no se pierde al editar.
  const mac = () => staged.find((row) => row.id === id(8))!;
  const notesOf = (row: any) => JSON.parse(row.notes || '{}');
  // Colarlo en las notas no sirve: sin purchaseCost el costo queda como estaba (aquí, sin costo).
  await controller.updateStaged(as('ayudante'), id(8), { notes: JSON.stringify({ color: 'Gris', valor: { costoTotal: 1 } }) });
  assert.deepEqual(notesOf(mac()), { color: 'Gris' });
  await assert.rejects(() => controller.updateStaged(as('admin'), id(8), { purchaseCost: '900' }), /Forbidden|tienda dueña/);
  await assert.rejects(() => controller.updateStaged(as('afiliado'), id(8), { purchaseCost: '900' }), /Forbidden/);
  await assert.rejects(() => controller.updateStaged(as('otro'), id(8), { purchaseCost: '900' }), /Forbidden/);
  await assert.rejects(() => controller.updateStaged(as('externo'), id(8), { purchaseCost: '-5' }), /Precio de costo inválido/);
  // Una venta anterior sin costo se completa al registrar el costo.
  await controller.updateStaged(as('externo'), id(8), { title: 'Mac publicado' });
  await query(`INSERT INTO sold_records (product_id, sku, sale_price, owner_user_id, quantity) VALUES ($1, 'JP-8', 2000, 3, 1), ($1, 'JP-8', 2000, 5, 1)`, [id(8)]);
  await controller.updateStaged(as('externo'), id(8), { purchaseCost: '1500.5', notes: JSON.stringify({ color: 'Gris' }) });
  assert.deepEqual(notesOf(mac()), { color: 'Gris', valor: { costoTotal: 1500.5 } });
  assert.deepEqual((await query(`SELECT owner_user_id, cost_amount::float8 AS cost FROM sold_records WHERE sku = 'JP-8' ORDER BY owner_user_id`)).map((r: any) => [r.owner_user_id, r.cost]), [[3, 1500.5], [5, null]]);
  // Guardar las notas sin el campo (o con otro costo dentro) conserva el costo.
  await controller.updateStaged(as('ayudante'), id(8), { notes: JSON.stringify({ color: 'Plata', valor: { costoTotal: 3 } }) });
  assert.deepEqual(notesOf(mac()), { color: 'Plata', valor: { costoTotal: 1500.5 } });
  // El equipo está vinculado a la tienda: también registra el costo.
  await controller.updateStaged(as('ayudante'), id(8), { purchaseCost: 1400 });
  assert.deepEqual(notesOf(mac()), { color: 'Plata', valor: { costoTotal: 1400 } });
  // Vaciarlo lo quita.
  await controller.updateStaged(as('externo'), id(8), { purchaseCost: '' });
  assert.deepEqual(notesOf(mac()), { color: 'Plata' });
  // Costo de la venta: por unidad × cantidad, solo en unidades de un vendedor externo.
  assert.equal(saleCostAmount({ owner_user_id: 3, category: 'macbook', notes: JSON.stringify({ valor: { costoTotal: 1200 } }) }, 1), 1200);
  assert.equal(saleCostAmount({ owner_user_id: 3, category: 'accesorios', notes: { costoCompraUnitario: 12.5 } }, 4), 50);
  assert.equal(saleCostAmount({ owner_user_id: null, category: 'macbook', notes: { valor: { costoTotal: 1200 } } }, 1), null);
  assert.equal(saleCostAmount({ owner_user_id: 3, category: 'macbook', notes: {} }, 1), null);

  // Cada tienda ve solo sus costos: Macsomenos (admin) los suyos; el vendedor y su equipo, los de su tienda.
  assert.equal(canSeeCostsOf(tokens.admin, null), true);
  assert.equal(canSeeCostsOf(tokens.admin, 3), false);
  assert.equal(canSeeCostsOf(tokens.externo, 3), true);
  assert.equal(canSeeCostsOf(tokens.ayudante, 3), true);
  assert.equal(canSeeCostsOf(tokens.otro, 3), false);
  assert.equal(canSeeCostsOf(tokens.afiliado, null), false);
  assert.equal(canSeeCostsOf(tokens.externo, null), false);
  // Una tienda no vende «en almacén».
  await assert.rejects(() => controller.markStagedSold(as('externo'), id(7), { saleDate: '2026-12-01', salePrice: 100, customerName: 'Ana', customerPhone: '999', salePlaceType: 'almacen' }), /no tienen almacén/);

  console.log('seller-permissions.test.ts ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
