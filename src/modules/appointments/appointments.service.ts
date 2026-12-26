import { accessoryCodeFrom, commercialSkuSql, withCommercialSkus } from '../../utils/accessory-sku';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { normalizeCustomerContact } from '../../utils/customer-contact';
import { ownerUserIdForStaff, StaffPayload } from '../../utils/staff-auth';
import { ensureAppointmentsTable } from './appointments.schema';
import { computeReminders, skippedReminders, skipPending } from './appointment-time';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2})?$/;
/** Resultados de una cita: miden la conversión cita → venta. */
export const OUTCOMES = ['purchased', 'no_purchase', 'no_response'] as const;
export type AppointmentOutcome = (typeof OUTCOMES)[number];
/**
 * 'done' ("Realizada") es un estado legado: ya no se puede asignar, pero las citas antiguas lo conservan
 * (no se migran a 'purchased' porque inflaría la conversión) y se pueden reclasificar a un resultado.
 */
const LEGACY_DONE = 'done';
const STATUSES: string[] = ['scheduled', 'cancelled', ...OUTCOMES, LEGACY_DONE];
const SETTABLE: string[] = ['scheduled', 'cancelled', ...OUTCOMES];
/** Filtro de listado 'closed': todas las citas con resultado, incluido el legado. */
const CLOSED: string[] = [...OUTCOMES, LEGACY_DONE];
const SKIP_REASONS: Record<string, string> = {
  cancelled: 'cita cancelada', purchased: 'compra hecha', no_purchase: 'no compró', no_response: 'no respondió',
};

const pct = (part: number, total: number) => (total > 0 ? Math.round((part / total) * 1000) / 10 : 0);

/**
 * Resumen de resultados. Los porcentajes se calculan sobre las citas con resultado
 * (compra hecha + no compró + no respondió); agendadas, canceladas y legadas quedan fuera del denominador.
 */
export function outcomeSummary(counts: Record<string, number>) {
  const n = (key: string) => Math.max(0, Math.trunc(Number(counts[key]) || 0));
  const withOutcome = OUTCOMES.reduce((sum, key) => sum + n(key), 0);
  const outcomes = Object.fromEntries(OUTCOMES.map((key) => [key, { count: n(key), percent: pct(n(key), withOutcome) }])) as Record<AppointmentOutcome, { count: number; percent: number }>;
  return {
    withOutcome,
    outcomes,
    conversionRate: outcomes.purchased.percent,
    legacyDone: n(LEGACY_DONE),
    scheduled: n('scheduled'),
    cancelled: n('cancelled'),
  };
}
const COLUMNS = `id, customer_name, customer_contact, product_id, product_title, sku, scheduled_at, note, status,
  appointment_type, delivery_location, owner_user_id, created_by, source_request_id, reminders, created_at, updated_at`;
const TYPES = ['almacen', 'entrega'];

function appointmentType(value: unknown) {
  const type = String(value ?? '').trim() || 'almacen';
  if (!TYPES.includes(type)) throw new BadRequestException('El tipo de cita debe ser almacén o entrega.');
  return type;
}

/** Tipo y lugar: el lugar es obligatorio para entregas y se descarta en citas de almacén. */
function typeAndLocation(typeValue: unknown, locationValue: unknown) {
  const type = appointmentType(typeValue);
  const location = type === 'entrega' ? text(locationValue, 'El lugar de entrega', 300, true) : null;
  return { type, location };
}

/** Fecha de la cita: null explícito = "Próximas semanas" (por definir); cualquier otro valor debe ser ISO. */
function scheduledAtOrUndated(value: unknown): Date | null {
  return value === null ? null : parseScheduledAt(value, 'scheduledAt');
}

/** Fecha ISO; sin zona horaria se interpreta como hora de Lima. */
export function parseScheduledAt(value: unknown, field = 'scheduledAt'): Date {
  const text = String(value ?? '').trim();
  if (!ISO.test(text)) throw new BadRequestException(`${field} debe ser una fecha ISO válida.`);
  const date = new Date(/(Z|[+-]\d{2}:\d{2})$/.test(text) ? text : `${text}-05:00`);
  if (Number.isNaN(date.getTime())) throw new BadRequestException(`${field} debe ser una fecha ISO válida.`);
  return date;
}

function text(value: unknown, field: string, max: number, required = false): string | null {
  const out = String(value ?? '').replace(/\s+/g, ' ').trim();
  if (!out) {
    if (required) throw new BadRequestException(`${field} es obligatorio.`);
    return null;
  }
  if (out.length > max) throw new BadRequestException(`${field} no puede superar ${max} caracteres.`);
  return out;
}

function contact(value: unknown) {
  const normalized = normalizeCustomerContact(value);
  if (!normalized) throw new BadRequestException('El número o usuario de WhatsApp es obligatorio.');
  if (!normalized.startsWith('@') && !/^\d{7,15}$/.test(normalized)) throw new BadRequestException('El número debe tener entre 7 y 15 dígitos.');
  return normalized;
}

function uuidOrNull(value: unknown, field: string) {
  if (value === null || value === undefined || value === '') return null;
  if (!UUID.test(String(value))) throw new BadRequestException(`${field} no es válido.`);
  return String(value);
}

/** Cita "Próximas semanas" (sin fecha): no hay avisos que programar hasta que se fije la fecha. */
function remindersFor(date: Date | null, ownerUserId: number | null = null) {
  if (!date) return {};
  try {
    const now = new Date();
    if (ownerUserId !== null) {
      if (date.getTime() <= now.getTime()) throw new Error('PAST');
      // Los avisos por WhatsApp son solo para Macsomenos, no para vendedores independientes.
      return skippedReminders(date, 'vendedor independiente: avisos solo para Macsomenos');
    }
    return computeReminders(date, now);
  } catch {
    throw new BadRequestException('La cita no puede estar en el pasado.');
  }
}

@Injectable()
export class AppointmentsService {
  constructor(private db: DataSource) {}

  private async rows(sql: string, params: unknown[]) {
    const result = await this.db.query(sql, params);
    return (Array.isArray(result?.[0]) ? result[0] : result) as any[];
  }

  private async load(staff: StaffPayload, id: string) {
    if (!UUID.test(String(id))) throw new BadRequestException('Identificador de cita no válido.');
    const rows = await this.rows(`SELECT ${COLUMNS} FROM appointments WHERE id = $1 AND owner_user_id IS NOT DISTINCT FROM $2`, [id, ownerUserIdForStaff(staff)]);
    if (!rows[0]) throw new NotFoundException('Cita no encontrada.');
    return rows[0];
  }

  async list(staff: StaffPayload, q: { from?: string; to?: string; status?: string }) {
    await ensureAppointmentsTable(this.db);
    const params: unknown[] = [ownerUserIdForStaff(staff)];
    const where = ['owner_user_id IS NOT DISTINCT FROM $1'];
    const status = String(q.status || 'scheduled');
    if (status === 'closed') {
      params.push(CLOSED);
      where.push(`status = ANY($${params.length}::text[])`);
    } else if (status !== 'all') {
      if (!STATUSES.includes(status)) throw new BadRequestException('Estado no válido.');
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    // Sin "from", las agendadas arrancan 7 días atrás: así las próximas no quedan fuera del LIMIT.
    // Las citas sin fecha ("Próximas semanas") no tienen día: entran salvo que se pida un rango explícito.
    const range: string[] = [];
    const from = q.from ? parseScheduledAt(q.from, 'from') : status === 'scheduled' ? new Date(Date.now() - 7 * 86400000) : null;
    if (from) { params.push(from); range.push(`scheduled_at >= $${params.length}`); }
    if (q.to) { params.push(parseScheduledAt(q.to, 'to')); range.push(`scheduled_at < $${params.length}`); }
    if (range.length) where.push(q.from || q.to ? range.join(' AND ') : `(${range.join(' AND ')} OR scheduled_at IS NULL)`);
    const items = await this.rows(`SELECT ${COLUMNS} FROM appointments WHERE ${where.join(' AND ')}
      ORDER BY scheduled_at ${status === 'scheduled' ? 'ASC' : 'DESC'} NULLS LAST, id LIMIT 500`, params);
    // Los avisos por WhatsApp solo existen para las citas de Macsomenos (sin dueño independiente).
    return { items: await withCommercialSkus((sql, values = []) => this.rows(sql, values), items), remindersEnabled: ownerUserIdForStaff(staff) === null };
  }

  /** Conteo por estado del dueño (opcionalmente por rango de fecha de la cita) y porcentaje de cada resultado. */
  async summary(staff: StaffPayload, q: { from?: string; to?: string } = {}) {
    await ensureAppointmentsTable(this.db);
    const params: unknown[] = [ownerUserIdForStaff(staff)];
    const where = ['owner_user_id IS NOT DISTINCT FROM $1'];
    if (q.from) { params.push(parseScheduledAt(q.from, 'from')); where.push(`scheduled_at >= $${params.length}`); }
    if (q.to) { params.push(parseScheduledAt(q.to, 'to')); where.push(`scheduled_at < $${params.length}`); }
    const rows = await this.rows(`SELECT status, COUNT(*)::int AS count FROM appointments WHERE ${where.join(' AND ')} GROUP BY status`, params);
    const counts: Record<string, number> = {};
    for (const row of rows) counts[row.status] = Number(row.count) || 0;
    return outcomeSummary(counts);
  }

  /** Autocompletar producto de la cita: borradores y publicados (no vendidos/ocultos), sin disparar sincronización. */
  async searchProducts(staff: StaffPayload, q: string) {
    const term = String(q ?? '').trim().slice(0, 100);
    if (term.length < 2) return { items: [] as any[] };
    const code = accessoryCodeFrom(term);
    const like = `%${(code ? `ACC-${code}` : term).replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await this.rows(`SELECT s.id, ${commercialSkuSql('s')} AS sku, s.title, s.status, p.id AS catalog_product_id
      FROM staged_products s LEFT JOIN products p ON p.sku = s.sku
      WHERE s.owner_user_id IS NOT DISTINCT FROM $1 AND s.status NOT IN ('sold', 'hidden')
        AND (s.title ILIKE $2 ESCAPE '\\' OR ${commercialSkuSql('s')} ILIKE $2 ESCAPE '\\')
      ORDER BY s.updated_at DESC LIMIT 20`, [ownerUserIdForStaff(staff), like]);
    return { items: rows };
  }

  async create(staff: StaffPayload, body: any) {
    await ensureAppointmentsTable(this.db);
    const scheduledAt = scheduledAtOrUndated(body?.scheduledAt);
    const reminders = remindersFor(scheduledAt, ownerUserIdForStaff(staff));
    const { type, location } = typeAndLocation(body?.appointmentType, body?.deliveryLocation);
    const values = [
      text(body?.customerName, 'El cliente', 120), contact(body?.customerContact), uuidOrNull(body?.productId, 'productId'),
      text(body?.productTitle, 'El producto', 200, true), text(body?.sku, 'El SKU', 80), scheduledAt, text(body?.note, 'La nota', 500),
      ownerUserIdForStaff(staff), Number(staff.sub) || null, uuidOrNull(body?.sourceRequestId, 'sourceRequestId'), JSON.stringify(reminders),
      type, location,
    ];
    const rows = await this.rows(`INSERT INTO appointments (customer_name, customer_contact, product_id, product_title, sku, scheduled_at, note,
      owner_user_id, created_by, source_request_id, reminders, appointment_type, delivery_location)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb,$12,$13) RETURNING ${COLUMNS}`, values);
    return rows[0];
  }

  async update(staff: StaffPayload, id: string, body: any) {
    await ensureAppointmentsTable(this.db);
    const current = await this.load(staff, id);
    const sets: string[] = [];
    const params: unknown[] = [id];
    const set = (column: string, value: unknown, cast = '') => { params.push(value); sets.push(`${column} = $${params.length}${cast}`); };
    const has = (key: string) => body && Object.prototype.hasOwnProperty.call(body, key);
    if (has('customerName')) set('customer_name', text(body.customerName, 'El cliente', 120));
    if (has('customerContact')) set('customer_contact', contact(body.customerContact));
    if (has('productId')) set('product_id', uuidOrNull(body.productId, 'productId'));
    if (has('productTitle')) set('product_title', text(body.productTitle, 'El producto', 200, true));
    if (has('sku')) set('sku', text(body.sku, 'El SKU', 80));
    if (has('note')) set('note', text(body.note, 'La nota', 500));
    if (has('appointmentType') || has('deliveryLocation')) {
      const { type, location } = typeAndLocation(
        has('appointmentType') ? body.appointmentType : current.appointment_type,
        has('deliveryLocation') ? body.deliveryLocation : current.delivery_location,
      );
      set('appointment_type', type);
      set('delivery_location', location);
    }
    if (has('scheduledAt')) {
      const next = scheduledAtOrUndated(body.scheduledAt);
      const before = current.scheduled_at ? new Date(current.scheduled_at).getTime() : null;
      if ((next ? next.getTime() : null) !== before) {
        if (current.status !== 'scheduled') throw new BadRequestException('Solo se puede reprogramar una cita agendada.');
        set('scheduled_at', next);
        set('reminders', JSON.stringify(remindersFor(next, current.owner_user_id ?? null)), '::jsonb');
      }
    }
    if (!sets.length) return current;
    const rows = await this.rows(`UPDATE appointments SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`, params);
    return rows[0];
  }

  async changeStatus(staff: StaffPayload, id: string, body: any) {
    await ensureAppointmentsTable(this.db);
    const status = String(body?.status || '');
    if (status === LEGACY_DONE) throw new BadRequestException('Elige el resultado de la cita: compra hecha, no compró o no respondió.');
    if (!SETTABLE.includes(status)) throw new BadRequestException('Estado no válido.');
    const current = await this.load(staff, id);
    if (current.status === status) return current;
    const date = current.scheduled_at ? new Date(current.scheduled_at) : null;
    // Volver a agendar una cita ya pasada (p. ej. deshacer un resultado marcado por error) no es un error:
    // queda como "vencida sin resultado", sin avisos, para reprogramarla o registrar el resultado correcto.
    const reminders = status !== 'scheduled'
      ? skipPending(current.reminders, SKIP_REASONS[status])
      : date && date.getTime() <= Date.now()
        ? skippedReminders(date, 'la cita ya pasó')
        : remindersFor(date, current.owner_user_id ?? null);
    const rows = await this.rows(`UPDATE appointments SET status = $2, reminders = $3::jsonb, updated_at = now() WHERE id = $1 RETURNING ${COLUMNS}`,
      [id, status, JSON.stringify(reminders)]);
    return rows[0];
  }
}
