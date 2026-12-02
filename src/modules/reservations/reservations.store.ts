import { runOnce } from '../../utils/run-once';
import { limaDayKey } from '../appointments/appointment-time';

/** Cualquier ejecutor SQL (DataSource, EntityManager de una transacción). */
export type SqlRunner = { query: (sql: string, params?: unknown[]) => Promise<any> };

export const RESERVATION_STATUSES = ['active', 'paid', 'cancelled', 'released'] as const;
export type ReservationStatus = (typeof RESERVATION_STATUSES)[number];

// Reservas de una unidad concreta del inventario (distintas de stock-reservations, que reserva stock del carrito).
export const RESERVATIONS_DDL = [
  `CREATE TABLE IF NOT EXISTS unit_reservations (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    staged_id uuid NOT NULL,
    sku text NULL,
    product_title text NOT NULL,
    customer_name text NULL,
    customer_contact text NOT NULL,
    deposit_amount numeric(12,2) NOT NULL DEFAULT 0,
    from_date date NULL,
    until_date date NOT NULL,
    note text NULL,
    status text NOT NULL DEFAULT 'active',
    was_published boolean NOT NULL DEFAULT false,
    owner_user_id integer NULL,
    created_by integer NULL,
    sale_id text NULL,
    closed_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  // Una unidad no puede tener dos reservas activas a la vez.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_unit_reservations_active ON unit_reservations (staged_id) WHERE status = 'active'`,
  `CREATE INDEX IF NOT EXISTS idx_unit_reservations_owner ON unit_reservations (owner_user_id, status, until_date)`,
];

export function ensureReservationsTable(db: SqlRunner) {
  return runOnce('unit_reservations:table', async () => {
    for (const sql of RESERVATIONS_DDL) await db.query(sql);
  });
}

export const RESERVATION_COLUMNS = `id, staged_id, sku, product_title, customer_name, customer_contact, deposit_amount,
  to_char(from_date, 'YYYY-MM-DD') AS from_date, to_char(until_date, 'YYYY-MM-DD') AS until_date, note, status, was_published,
  owner_user_id, created_by, sale_id, closed_at, created_at, updated_at`;

function rowsOf(result: any): any[] {
  return (Array.isArray(result?.[0]) ? result[0] : result) || [];
}

/** Atrasada: sigue activa y en Lima ya pasó el último día de la reserva. */
export function isOverdue(row: { status?: string; until_date?: string | null }, now: Date = new Date()) {
  return row.status === 'active' && !!row.until_date && limaDayKey(now) > String(row.until_date).slice(0, 10);
}

export function withOverdue<T extends { status?: string; until_date?: string | null }>(row: T, now: Date = new Date()) {
  return { ...row, overdue: isOverdue(row, now) };
}

/** Reservas activas indexadas por unidad del inventario. Tolera que la tabla aún no exista. */
export async function activeReservationsByStaged(db: SqlRunner, stagedIds: string[], opts: { lock?: boolean } = {}) {
  const map = new Map<string, any>();
  const ids = Array.from(new Set(stagedIds.map(String).filter((id) => /^[0-9a-f-]{36}$/i.test(id))));
  if (!ids.length) return map;
  await ensureReservationsTable(db);
  const rows = rowsOf(await db.query(`SELECT ${RESERVATION_COLUMNS} FROM unit_reservations WHERE status = 'active' AND staged_id = ANY($1::uuid[])${opts.lock ? ' FOR UPDATE' : ''}`, [ids]));
  for (const row of rows) map.set(String(row.staged_id), withOverdue(row));
  return map;
}

/** Añade `reservation` (o null) a cada unidad del listado de inventario. */
export async function attachReservations<T extends { id?: string }>(db: SqlRunner, items: T[]): Promise<Array<T & { reservation: any }>> {
  const map = await activeReservationsByStaged(db, items.map((item) => String(item?.id || '')));
  return items.map((item) => {
    const r = map.get(String(item?.id || ''));
    return {
      ...item,
      reservation: r
        ? { id: r.id, customerName: r.customer_name, customerContact: r.customer_contact, amount: Number(r.deposit_amount), fromDate: r.from_date, untilDate: r.until_date, note: r.note || null, overdue: r.overdue }
        : null,
    };
  });
}

/**
 * La venta de la unidad cierra su reserva activa: "pagada" si compró el mismo cliente
 * que reservó; si compró otra persona, la reserva queda "liberada" (su adelanto no se cobró con esa venta).
 */
export async function closeReservationOnSale(db: SqlRunner, stagedId: string, saleId: unknown, buyerContact: string | null) {
  await ensureReservationsTable(db);
  await db.query(`UPDATE unit_reservations
      SET status = CASE WHEN $3::text IS NOT NULL AND customer_contact = $3::text THEN 'paid' ELSE 'released' END,
        sale_id = $2, closed_at = now(), updated_at = now()
      WHERE staged_id = $1 AND status = 'active'`,
    [stagedId, saleId === null || saleId === undefined ? null : String(saleId), buyerContact || null]);
}

/**
 * Anular una venta reabre la reserva que esa venta había cerrado (pagada o liberada): la unidad vuelve
 * al inventario como reservada, con su cliente, monto y plazo. Solo pasa a producto normal si luego
 * se anula la reserva. Devuelve la reserva reabierta (o null si la venta no cerraba ninguna).
 */
export async function restoreReservationOfSale(db: SqlRunner, saleId: unknown): Promise<{ id: string; staged_id: string } | null> {
  if (saleId === null || saleId === undefined || saleId === '') return null;
  await ensureReservationsTable(db);
  const rows = rowsOf(await db.query(
    `UPDATE unit_reservations r SET status = 'active', sale_id = NULL, closed_at = NULL, updated_at = now()
      WHERE r.sale_id = $1 AND r.status IN ('paid', 'released')
        AND NOT EXISTS (SELECT 1 FROM unit_reservations o WHERE o.staged_id = r.staged_id AND o.status = 'active')
      RETURNING r.id, r.staged_id`,
    [String(saleId)],
  ));
  return rows[0] ? { id: String(rows[0].id), staged_id: String(rows[0].staged_id) } : null;
}

/**
 * Dentro de la transacción que publica: bloquea las unidades y sus reservas, rechaza si alguna
 * reserva sigue vigente y libera las atrasadas. Así una reserva o una ampliación de plazo
 * simultánea no puede quedar activa sobre una unidad publicada.
 */
export async function claimUnitsForPublish(mgr: SqlRunner, stagedIds: string[]) {
  const ids = Array.from(new Set(stagedIds.map(String).filter((id) => /^[0-9a-f-]{36}$/i.test(id))));
  if (!ids.length) return;
  await mgr.query(`SELECT id FROM staged_products WHERE id = ANY($1::uuid[]) ORDER BY id FOR UPDATE`, [ids]);
  const map = await activeReservationsByStaged(mgr, ids, { lock: true });
  for (const r of map.values()) {
    if (!r.overdue) throw new ReservationBlockedError(blockMessage(r));
  }
  for (const r of map.values()) {
    await mgr.query(`UPDATE unit_reservations SET status = 'released', closed_at = now(), updated_at = now() WHERE id = $1 AND status = 'active'`, [r.id]);
  }
}

export class ReservationBlockedError extends Error {}

const blockMessage = (r: any) => `El equipo ${r.sku || r.product_title} está reservado hasta el ${r.until_date}. Cancela la reserva o espera a que venza para publicarlo.`;

/** Mensaje si la unidad tiene una reserva activa (vigente o atrasada); para operaciones que no deben tocarla, como borrar. */
export async function activeReservationMessage(db: SqlRunner, stagedId: string): Promise<string | null> {
  const r = (await activeReservationsByStaged(db, [stagedId])).get(String(stagedId));
  return r ? `El equipo tiene una reserva ${r.overdue ? 'atrasada' : 'activa'} de ${r.customer_name || r.customer_contact}. Cancélala en Solicitudes → Reservas antes de eliminarlo.` : null;
}

/** Antes de publicar: devuelve el motivo de bloqueo si alguna unidad tiene una reserva vigente (no atrasada). */
export async function reservationPublishBlock(db: SqlRunner, stagedIds: string[]): Promise<string | null> {
  const map = await activeReservationsByStaged(db, stagedIds);
  for (const r of map.values()) {
    if (!r.overdue) return blockMessage(r);
  }
  return null;
}

/** Tras publicar: las reservas atrasadas de esas unidades quedan liberadas. */
export async function releaseOverdueReservations(db: SqlRunner, stagedIds: string[]) {
  const map = await activeReservationsByStaged(db, stagedIds);
  for (const r of map.values()) {
    if (!r.overdue) continue;
    await db.query(`UPDATE unit_reservations SET status = 'released', closed_at = now(), updated_at = now() WHERE id = $1 AND status = 'active'`, [r.id]);
  }
}
