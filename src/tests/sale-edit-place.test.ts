import 'reflect-metadata';
import assert from 'node:assert/strict';
import { AdminController, saleDateValue } from '../modules/catalog-admin/admin.controller';

// Editar venta: el lugar de entrega se guarda, pero cambiarlo solo no reenvía a Servicios.
async function main() {
  const sale: any = {
    id: 'sale-1', product_id: 'p1', product_title: 'iPhone', sale_price: '2000', owner_user_id: null,
    sold_at: new Date('2026-12-01T17:00:00.000Z'), sale_place_type: 'almacen', sale_location: null,
  };
  const manager: any = {
    query: async (sql: string, params: any[] = []) => {
      if (sql.includes('SELECT * FROM sold_records')) return [{ ...sale }];
      if (sql.includes('UPDATE sold_records')) {
        Object.assign(sale, { sale_price: params[0], sold_at: params[1], sale_place_type: params[2], sale_location: params[3] });
        return [[{ ...sale }], 1];
      }
      return [];
    },
  };
  const productRepo: any = { findOne: async () => ({ title: 'iPhone' }), manager };
  let syncs = 0;
  const salesSync: any = { syncSaleEdit: async () => { syncs += 1; return { ok: true }; } };
  const tokens: Record<string, any> = {
    admin: { sub: 1, username: 'admin', role: 'ADMIN', parentUserId: null },
    tienda: { sub: 3, username: 'tienda', role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null },
  };
  const auth: any = { verifyToken: (token: string) => tokens[token] };
  const controller: any = new AdminController(auth, {} as any, {} as any, productRepo, {} as any, {} as any, salesSync);
  controller.ensureSoldRecordsTable = async () => {};
  const edit = (body: any, who = 'admin') => controller.updateSale(`Bearer ${who}`, 'sale-1', { saleDate: '2026-12-01', salePrice: '2000', ...body });

  // Solo cambia el lugar: se guarda normalizado y no se envía a Servicios.
  const placeOnly = await edit({ salePlaceType: 'otro', saleLocation: '  shalom ' });
  assert.deepEqual([placeOnly.item.sale_place_type, placeOnly.item.sale_location, placeOnly.sync, syncs], ['otro', 'Shalom', null, 0]);

  // Sin el campo de lugar se conserva el guardado.
  await edit({});
  assert.deepEqual([sale.sale_place_type, sale.sale_location, syncs], ['otro', 'Shalom', 0]);

  // «Otro lado» sin texto se rechaza.
  await assert.rejects(() => edit({ salePlaceType: 'otro', saleLocation: ' ' }), /lugar/);

  // Cambia el precio (y el lugar): sí se envía a Servicios.
  await edit({ salePrice: '2100', salePlaceType: 'almacen' });
  assert.deepEqual([sale.sale_place_type, sale.sale_location, syncs], ['almacen', null, 1]);

  // Una tienda externa no puede marcar Almacén.
  sale.owner_user_id = 3;
  await assert.rejects(() => edit({ salePlaceType: 'almacen' }, 'tienda'), /almacén/);

  // Venta de hoy antes del mediodía: hora actual; después del mediodía u otro día: mediodía de Lima.
  const at = (day: string, now: string) => saleDateValue(day, new Date(), new Date(now))!.toISOString();
  assert.equal(at('2026-12-26', '2026-12-26T06:57:00.000Z'), '2026-12-26T06:57:00.000Z');
  assert.equal(at('2026-12-26', '2026-12-26T20:00:00.000Z'), '2026-12-26T17:00:00.000Z');
  assert.equal(at('2026-12-25', '2026-12-26T06:57:00.000Z'), '2026-12-25T17:00:00.000Z');
  console.log('sale-edit-place ok');
}

main().catch((error) => { console.error(error); process.exit(1); });
