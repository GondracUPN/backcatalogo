import { withCommercialSkus } from '../../utils/accessory-sku';
import { runOnce } from '../../utils/run-once';
import type { SqlRunner } from './seller-profiles.store';

/**
 * Solicitudes para eliminar del inventario o despublicar un producto, hechas por quien no puede
 * hacerlo directamente (vendedor afiliado → las aprueba el admin; cuenta del equipo de un vendedor
 * externo → las aprueba ese vendedor). owner_user_id es el dueño de los datos (null = Macsomenos).
 */
export const DELETE_REQUESTS_DDL = [
  `CREATE TABLE IF NOT EXISTS product_delete_requests (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    action text NOT NULL,
    staged_id uuid NULL,
    product_id uuid NULL,
    sku text NULL,
    product_title text NOT NULL,
    owner_user_id integer NULL,
    requested_by integer NULL,
    requested_by_name text NULL,
    reason text NULL,
    status text NOT NULL DEFAULT 'pending',
    resolved_by integer NULL,
    resolved_at timestamptz NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  )`,
  // Una sola solicitud pendiente por acción y producto.
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_product_delete_requests_pending
    ON product_delete_requests (action, COALESCE(staged_id, product_id)) WHERE status = 'pending'`,
  `CREATE INDEX IF NOT EXISTS idx_product_delete_requests_owner ON product_delete_requests (owner_user_id, status, created_at)`,
];

export function ensureDeleteRequestsTable(db: SqlRunner) {
  return runOnce('product_delete_requests:table', async () => {
    for (const sql of DELETE_REQUESTS_DDL) await db.query(sql);
  });
}

export type DeleteAction = 'delete' | 'unpublish';

function rowsOf(result: any): any[] {
  return (Array.isArray(result?.[0]) ? result[0] : result) || [];
}

export const DELETE_REQUEST_COLUMNS = `id, action, staged_id, product_id, sku, product_title, owner_user_id, requested_by,
  requested_by_name, reason, status, resolved_by, resolved_at, created_at`;

/** Crea (o devuelve la ya pendiente) la solicitud de eliminar/despublicar. */
export async function createDeleteRequest(db: SqlRunner, input: {
  action: DeleteAction; stagedId?: string | null; productId?: string | null; sku?: string | null; title: string;
  ownerUserId: number | null; requestedBy: number | null; requestedByName: string | null; reason?: string | null;
}) {
  await ensureDeleteRequestsTable(db);
  const key = input.stagedId || input.productId;
  const existing = rowsOf(await db.query(
    `SELECT ${DELETE_REQUEST_COLUMNS} FROM product_delete_requests WHERE action = $1 AND COALESCE(staged_id, product_id) = $2::uuid AND status = 'pending' LIMIT 1`,
    [input.action, key],
  ))[0];
  if (existing) return { request: existing, created: false };
  const rows = rowsOf(await db.query(
    `INSERT INTO product_delete_requests (action, staged_id, product_id, sku, product_title, owner_user_id, requested_by, requested_by_name, reason)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING RETURNING ${DELETE_REQUEST_COLUMNS}`,
    [input.action, input.stagedId || null, input.productId || null, input.sku || null, input.title.slice(0, 300), input.ownerUserId,
      input.requestedBy, input.requestedByName, input.reason ? String(input.reason).slice(0, 500) : null],
  ));
  if (rows[0]) return { request: rows[0], created: true };
  // Carrera con otra solicitud igual: devuelve la que ganó.
  const winner = rowsOf(await db.query(
    `SELECT ${DELETE_REQUEST_COLUMNS} FROM product_delete_requests WHERE action = $1 AND COALESCE(staged_id, product_id) = $2::uuid AND status = 'pending' LIMIT 1`,
    [input.action, key],
  ))[0];
  return { request: winner, created: false };
}

export async function listDeleteRequests(db: SqlRunner, ownerUserId: number | null, status = 'pending') {
  await ensureDeleteRequestsTable(db);
  const rows = rowsOf(await db.query(
    `SELECT ${DELETE_REQUEST_COLUMNS} FROM product_delete_requests
     WHERE owner_user_id IS NOT DISTINCT FROM $1 AND status = $2 ORDER BY created_at DESC LIMIT 200`,
    [ownerUserId, status],
  ));
  return withCommercialSkus(async (sql, params) => rowsOf(await db.query(sql, params)), rows);
}

export async function loadDeleteRequest(db: SqlRunner, id: string, ownerUserId: number | null) {
  await ensureDeleteRequestsTable(db);
  if (!/^[0-9a-f-]{36}$/i.test(String(id))) return null;
  return rowsOf(await db.query(
    `SELECT ${DELETE_REQUEST_COLUMNS} FROM product_delete_requests WHERE id = $1 AND owner_user_id IS NOT DISTINCT FROM $2`,
    [id, ownerUserId],
  ))[0] || null;
}

/**
 * Reserva la solicitud para aprobarla (status 'approving'): así un rechazo simultáneo no puede
 * cerrarla mientras se ejecuta el borrado. Una reserva abandonada (caída a mitad) se recupera a los 5 minutos.
 */
export async function claimDeleteRequest(db: SqlRunner, id: string) {
  const rows = rowsOf(await db.query(
    `UPDATE product_delete_requests SET status = 'approving', resolved_at = now()
      WHERE id = $1 AND (status = 'pending' OR (status = 'approving' AND resolved_at < now() - interval '5 minutes'))
      RETURNING id`,
    [id],
  ));
  return rows.length > 0;
}

/** Termina la aprobación reservada con claimDeleteRequest. */
export async function finishDeleteRequest(db: SqlRunner, id: string, resolvedBy: number | null) {
  await db.query(
    `UPDATE product_delete_requests SET status = 'approved', resolved_by = $2, resolved_at = now() WHERE id = $1 AND status = 'approving'`,
    [id, resolvedBy],
  );
}

/** Si la aprobación falla, la solicitud vuelve a quedar pendiente (o se cierra si ya hay otra pendiente igual). */
export async function releaseDeleteRequest(db: SqlRunner, id: string) {
  try {
    await db.query(`UPDATE product_delete_requests SET status = 'pending', resolved_at = NULL WHERE id = $1 AND status = 'approving'`, [id]);
  } catch {
    await db.query(`UPDATE product_delete_requests SET status = 'rejected', resolved_at = now() WHERE id = $1 AND status = 'approving'`, [id]);
  }
}

/** Cierra una solicitud pendiente. Devuelve false si ya no estaba pendiente. */
export async function resolveDeleteRequest(db: SqlRunner, id: string, status: 'approved' | 'rejected', resolvedBy: number | null) {
  const rows = rowsOf(await db.query(
    `UPDATE product_delete_requests SET status = $2, resolved_by = $3, resolved_at = now() WHERE id = $1 AND status = 'pending' RETURNING id`,
    [id, status, resolvedBy],
  ));
  return rows.length > 0;
}
