import 'reflect-metadata';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { limaDayKey } from '../modules/appointments/appointment-time';
import { ReservationsService } from '../modules/reservations/reservations.service';
import {
  activeReservationMessage, attachReservations, claimUnitsForPublish, closeReservationOnSale, isOverdue, releaseOverdueReservations,
  restoreReservationOfSale, ReservationBlockedError, reservationPublishBlock, RESERVATIONS_DDL,
} from '../modules/reservations/reservations.store';

const dayOffset = (days: number) => limaDayKey(new Date(Date.now() + days * 86400000));

function pure() {
  const now = new Date('2026-12-01T20:00:00Z'); // 15:00 en Lima, 1/12.
  assert.equal(isOverdue({ status: 'active', until_date: '2026-12-01' }, now), false); // el último día aún puede pagar
  assert.equal(isOverdue({ status: 'active', until_date: '2026-11-30' }, now), true);
  assert.equal(isOverdue({ status: 'paid', until_date: '2026-11-30' }, now), false);
  // 23:30 en Lima del 30/11 = 04:30Z del 1/12: todavía es el 30 en Lima.
  assert.equal(isOverdue({ status: 'active', until_date: '2026-11-30' }, new Date('2026-12-01T04:30:00Z')), false);
}

async function main() {
  pure();
  const pg = new PGlite();
  const query = async (sql: string, params: any[] = []) => (await pg.query(sql, params)).rows;
  const db: any = {
    query,
    transaction: async (fn: (mgr: any) => Promise<any>) => {
      await pg.query('BEGIN');
      try {
        const out = await fn({ query });
        await pg.query('COMMIT');
        return out;
      } catch (error) {
        await pg.query('ROLLBACK');
        throw error;
      }
    },
  };
  await pg.exec(`
    CREATE TABLE staged_products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku text, title text, status text DEFAULT 'draft',
      category text NULL, stock int DEFAULT 1, owner_user_id int NULL, notes text NULL, price numeric DEFAULT 0,
      updated_at timestamptz DEFAULT now());
    CREATE TABLE products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku text, stock int DEFAULT 1);
    CREATE TABLE catalog_public (product_id uuid PRIMARY KEY, is_published boolean DEFAULT true);
  `);
  for (const sql of RESERVATIONS_DDL) await pg.exec(sql);
  const unit = async (sku: string, extra: Record<string, unknown> = {}) => {
    const row = { status: 'draft', category: null, owner_user_id: null, notes: null, ...extra };
    const rows: any = await query(`INSERT INTO staged_products (sku, title, status, category, owner_user_id, notes) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [sku, `iPhone ${sku}`, row.status, row.category, row.owner_user_id, row.notes]);
    return rows[0].id as string;
  };
  const publish = async (sku: string, stock = 1) => {
    const rows: any = await query(`INSERT INTO products (sku, stock) VALUES ($1,$2) RETURNING id`, [sku, stock]);
    await query(`INSERT INTO catalog_public (product_id, is_published) VALUES ($1, true)`, [rows[0].id]);
    return rows[0].id as string;
  };

  const service = new ReservationsService(db);
  const admin: any = { sub: 1, role: 'ADMIN' };
  const seller: any = { sub: 7, role: 'VENDEDOR' };
  const draftId = await unit('MS-1');
  const input = { stagedId: draftId, customerName: 'Ana', customerContact: '987 654 321', amount: '200', untilDate: dayOffset(3) };

  // Validaciones.
  await assert.rejects(() => service.create(admin, { ...input, stagedId: '' }), /Elige el equipo/);
  await assert.rejects(() => service.create(admin, { ...input, customerContact: '' }), /obligatorio/);
  await assert.rejects(() => service.create(admin, { ...input, amount: '' }), /cuánto dinero/);
  await assert.rejects(() => service.create(admin, { ...input, amount: '-5' }), /cuánto dinero/);
  await assert.rejects(() => service.create(admin, { ...input, untilDate: '' }), /fecha límite es obligatoria/);
  await assert.rejects(() => service.create(admin, { ...input, untilDate: '2026-02-30' }), /no es válida/);
  await assert.rejects(() => service.create(admin, { ...input, untilDate: dayOffset(-1) }), /pasado/);
  await assert.rejects(() => service.create(admin, { ...input, fromDate: dayOffset(5) }), /posterior/);

  // Un día concreto (sin inicio) y rango.
  const created = await service.create(admin, input);
  assert.equal(created.status, 'active');
  assert.equal(created.customer_contact, '987654321');
  assert.equal(Number(created.deposit_amount), 200);
  assert.equal(created.from_date, null);
  assert.equal(created.until_date, dayOffset(3));
  assert.equal(created.overdue, false);
  assert.equal(created.was_published, false);
  await assert.rejects(() => service.create(admin, input), /ya tiene una reserva activa/);

  const rangeId = await unit('MS-2');
  const ranged = await service.create(admin, { ...input, stagedId: rangeId, fromDate: dayOffset(0), untilDate: dayOffset(2) });
  assert.equal(ranged.from_date, dayOffset(0));
  // Rango de un solo día se guarda como día concreto.
  const sameDayId = await unit('MS-3');
  assert.equal((await service.create(admin, { ...input, stagedId: sameDayId, fromDate: dayOffset(1), untilDate: dayOffset(1) })).from_date, null);

  // Unidades no reservables.
  const accessoryId = await unit('ACC-1', { category: 'accesorios' });
  const soldId = await unit('MS-4', { status: 'sold' });
  const otherOwnerId = await unit('MS-5');
  await assert.rejects(() => service.create(admin, { ...input, stagedId: accessoryId }), /accesorios/);
  await assert.rejects(() => service.create(admin, { ...input, stagedId: soldId }), /no está disponible/);
  await assert.rejects(() => service.create(seller, { ...input, stagedId: otherOwnerId }), /Unauthorized/);

  // Publicada sola: sale del catálogo y vuelve al inventario.
  const publishedId = await unit('MS-6', { status: 'published' });
  const productId = await publish('MS-6');
  const fromCatalog = await service.create(admin, { ...input, stagedId: publishedId });
  assert.equal(fromCatalog.was_published, true);
  assert.equal(((await query(`SELECT is_published FROM catalog_public WHERE product_id = $1`, [productId])) as any)[0].is_published, false);
  assert.equal(((await query(`SELECT status FROM staged_products WHERE id = $1`, [publishedId])) as any)[0].status, 'draft');
  // Publicada junto a otras unidades: se rechaza y no cambia nada.
  const groupedId = await unit('MS-7', { status: 'published' });
  const groupedProduct = await publish('MS-7', 2);
  await assert.rejects(() => service.create(admin, { ...input, stagedId: groupedId }), /junto con otras unidades/);
  assert.equal(((await query(`SELECT is_published FROM catalog_public WHERE product_id = $1`, [groupedProduct])) as any)[0].is_published, true);
  const linkedId = await unit('MS-8', { status: 'published', notes: JSON.stringify({ linkedSkus: ['MS-9'] }) });
  await publish('MS-8');
  await assert.rejects(() => service.create(admin, { ...input, stagedId: linkedId }), /junto con otras unidades/);

  // Alcance por dueño.
  const sellerUnit = await unit('V-1', { owner_user_id: 7 });
  const sellerRes = await service.create(seller, { ...input, stagedId: sellerUnit });
  assert.equal(sellerRes.owner_user_id, 7);
  assert.equal((await service.list(seller, {})).items.length, 1);
  assert.equal((await service.list(admin, {})).items.length, 4);
  await assert.rejects(() => service.cancel(seller, created.id), /no encontrada/);

  // Búsqueda: excluye accesorios y vendidos; marca las reservadas.
  const found = (await service.searchProducts(admin, 'MS-')).items;
  assert.ok(found.every((item: any) => !String(item.sku).startsWith('ACC') && item.status !== 'sold'));
  assert.equal(found.find((item: any) => item.id === draftId).reserved, true);

  // Inventario: cada unidad lleva su reserva.
  const decorated = await attachReservations(db, [{ id: draftId }, { id: await unit('MS-10') }]);
  assert.equal(decorated[0].reservation.amount, 200);
  assert.equal(decorated[0].reservation.overdue, false);
  assert.equal(decorated[1].reservation, null);

  // Una ficha con varias unidades no se reserva (y no aparece en la búsqueda).
  const multiId = await unit('MS-11');
  await query(`UPDATE staged_products SET stock = 3 WHERE id = $1`, [multiId]);
  await assert.rejects(() => service.create(admin, { ...input, stagedId: multiId }), /varias unidades/);
  assert.equal((await service.searchProducts(admin, 'MS-11')).items.length, 0);

  // Borrar: una unidad reservada no se elimina.
  assert.match(String(await activeReservationMessage(db, draftId)), /reserva activa de Ana/);
  assert.equal(await activeReservationMessage(db, multiId), null);

  // Publicar: vigente bloquea (y la transacción no deja nada a medias); atrasada se libera al publicar.
  assert.match(String(await reservationPublishBlock(db, [draftId])), /reservado hasta/);
  await assert.rejects(() => db.transaction(async (mgr: any) => {
    await mgr.query(`UPDATE staged_products SET status = 'published' WHERE id = $1`, [draftId]);
    await claimUnitsForPublish(mgr, [draftId]);
  }), (error: unknown) => error instanceof ReservationBlockedError);
  assert.equal(((await query(`SELECT status FROM staged_products WHERE id = $1`, [draftId])) as any)[0].status, 'draft');
  await query(`UPDATE unit_reservations SET until_date = $2::date WHERE id = $1`, [ranged.id, dayOffset(-1)]);
  assert.equal(await reservationPublishBlock(db, [rangeId]), null);
  const overdueList = await service.list(admin, { status: 'overdue' });
  assert.deepEqual(overdueList.items.map((item: any) => item.id), [ranged.id]);
  assert.equal(overdueList.items[0].overdue, true);
  assert.equal(overdueList.counts.overdue, 1);
  assert.equal(overdueList.counts.active, 3);
  // Atrasada: se puede editar el monto sin mover la fecha vencida.
  assert.equal(Number((await service.update(admin, ranged.id, { amount: 80, fromDate: dayOffset(-3), untilDate: dayOffset(-1) })).deposit_amount), 80);
  await assert.rejects(() => service.update(admin, ranged.id, { untilDate: dayOffset(-2) }), /pasado/);
  await db.transaction((mgr: any) => claimUnitsForPublish(mgr, [rangeId]));
  assert.equal(((await query(`SELECT status FROM unit_reservations WHERE id = $1`, [ranged.id])) as any)[0].status, 'released');
  assert.equal(((await query(`SELECT status FROM unit_reservations WHERE id = $1`, [created.id])) as any)[0].status, 'active');
  await releaseOverdueReservations(db, [draftId]); // vigente: no se toca
  assert.equal(((await query(`SELECT status FROM unit_reservations WHERE id = $1`, [created.id])) as any)[0].status, 'active');

  // Editar: monto y fechas; no se puede mover al pasado.
  const edited = await service.update(admin, created.id, { amount: 350, untilDate: dayOffset(6) });
  assert.equal(Number(edited.deposit_amount), 350);
  assert.equal(edited.until_date, dayOffset(6));
  await assert.rejects(() => service.update(admin, created.id, { untilDate: dayOffset(-2) }), /pasado/);
  // Sin adelanto (cliente de confianza): monto 0, y luego se puede volver a poner un monto.
  assert.equal(Number((await service.update(admin, created.id, { amount: '0' })).deposit_amount), 0);
  assert.equal(Number((await service.update(admin, created.id, { amount: 350 })).deposit_amount), 350);

  // Venta al mismo cliente: pagada.
  await closeReservationOnSale(db, draftId, 42, '987654321');
  const paid: any = (await query(`SELECT status, sale_id FROM unit_reservations WHERE id = $1`, [created.id]))[0];
  assert.deepEqual([paid.status, paid.sale_id], ['paid', '42']);
  await assert.rejects(() => service.update(admin, created.id, { amount: 1 }), /activa/);
  assert.equal((await service.list(admin, { status: 'paid' })).items.length, 1);
  // Anular esa venta reabre la reserva (sigue separada en inventario, con su monto).
  assert.deepEqual(await restoreReservationOfSale(db, 42), { id: created.id, staged_id: draftId });
  const reopened: any = (await query(`SELECT status, sale_id, closed_at, deposit_amount FROM unit_reservations WHERE id = $1`, [created.id]))[0];
  assert.deepEqual([reopened.status, reopened.sale_id, reopened.closed_at, Number(reopened.deposit_amount)], ['active', null, null, 350]);
  assert.equal(await restoreReservationOfSale(db, 42), null); // ya no hay venta que deshacer
  assert.equal(await restoreReservationOfSale(db, 999), null); // venta sin reserva
  // Recién al anular la reserva pasa a producto normal.
  assert.equal((await service.cancel(admin, created.id)).status, 'cancelled');
  // Tras cerrarse, la unidad se puede volver a reservar; si compra otra persona, la reserva queda liberada.
  const again = await service.create(admin, input);
  assert.equal(again.status, 'active');
  await closeReservationOnSale(db, draftId, 43, '911111111');
  assert.equal(((await query(`SELECT status FROM unit_reservations WHERE id = $1`, [again.id])) as any)[0].status, 'released');

  // Cancelar.
  const cancelled = await service.cancel(admin, fromCatalog.id);
  assert.equal(cancelled.status, 'cancelled');
  await assert.rejects(() => service.cancel(admin, fromCatalog.id), /ya no está activa/);
  await assert.rejects(() => service.list(admin, { status: 'x' }), /Estado/);

  console.log('reservations.test.ts ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
