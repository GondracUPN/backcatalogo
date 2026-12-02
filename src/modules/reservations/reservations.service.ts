import { BadRequestException, Injectable, NotFoundException, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { normalizeCustomerContact } from '../../utils/customer-contact';
import { ownerUserIdForStaff, StaffPayload } from '../../utils/staff-auth';
import { limaDayKey } from '../appointments/appointment-time';
import { ensureReservationsTable, RESERVATION_COLUMNS, SqlRunner, withOverdue } from './reservations.store';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const VIEWS = ['active', 'overdue', 'paid', 'cancelled', 'released', 'all'];

function rowsOf(result: any): any[] {
  return (Array.isArray(result?.[0]) ? result[0] : result) || [];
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

function amount(value: unknown) {
  const n = Number(String(value ?? '').replace(',', '.'));
  if (value === '' || value === null || value === undefined || !Number.isFinite(n) || n < 0 || n > 1_000_000) {
    throw new BadRequestException('Indica con cuánto dinero se reservó (S/ 0 o más).');
  }
  return Math.round(n * 100) / 100;
}

function day(value: unknown, field: string, required: boolean): string | null {
  const out = String(value ?? '').trim();
  if (!out) {
    if (required) throw new BadRequestException(`${field} es obligatoria.`);
    return null;
  }
  const date = new Date(`${out}T00:00:00Z`);
  if (!DAY.test(out) || Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== out) throw new BadRequestException(`${field} no es válida.`);
  return out;
}

/** Fechas de la reserva: un día concreto (solo "hasta") o un rango desde–hasta. */
function dates(fromValue: unknown, untilValue: unknown, opts: { keepUntil?: string | null } = {}, now = new Date()) {
  const until = day(untilValue, 'La fecha límite', true) as string;
  const from = day(fromValue, 'La fecha de inicio', false);
  if (from && from > until) throw new BadRequestException('La fecha de inicio no puede ser posterior a la fecha límite.');
  // Una reserva atrasada se puede editar (monto, nota) sin moverle la fecha; solo una fecha nueva debe ser futura.
  if (until < limaDayKey(now) && until !== opts.keepUntil) throw new BadRequestException('La fecha límite no puede estar en el pasado.');
  return { from: from && from !== until ? from : null, until };
}

function parseNotes(value: unknown): any {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try { return JSON.parse(String(value)); } catch { return {}; }
}

@Injectable()
export class ReservationsService {
  constructor(private db: DataSource) {}

  private async rows(sql: string, params: unknown[], runner: SqlRunner = this.db) {
    return rowsOf(await runner.query(sql, params));
  }

  private async load(staff: StaffPayload, id: string) {
    if (!UUID.test(String(id))) throw new BadRequestException('Identificador de reserva no válido.');
    const rows = await this.rows(`SELECT ${RESERVATION_COLUMNS} FROM unit_reservations WHERE id = $1 AND owner_user_id IS NOT DISTINCT FROM $2`, [id, ownerUserIdForStaff(staff)]);
    if (!rows[0]) throw new NotFoundException('Reserva no encontrada.');
    return rows[0];
  }

  async list(staff: StaffPayload, q: { status?: string }) {
    await ensureReservationsTable(this.db);
    const view = String(q.status || 'active');
    if (!VIEWS.includes(view)) throw new BadRequestException('Estado no válido.');
    const params: unknown[] = [ownerUserIdForStaff(staff)];
    const where = ['owner_user_id IS NOT DISTINCT FROM $1'];
    if (view === 'active' || view === 'overdue') {
      params.push(limaDayKey(new Date()));
      where.push(`status = 'active'`, view === 'active' ? `until_date >= $2::date` : `until_date < $2::date`);
    } else if (view !== 'all') {
      params.push(view);
      where.push(`status = $2`);
    }
    const order = view === 'active' || view === 'overdue' ? 'until_date ASC, created_at ASC' : 'updated_at DESC';
    const items = await this.rows(`SELECT ${RESERVATION_COLUMNS} FROM unit_reservations WHERE ${where.join(' AND ')} ORDER BY ${order}, id LIMIT 500`, params);
    const counts = await this.rows(`SELECT
        COUNT(*) FILTER (WHERE status = 'active' AND until_date >= $2::date)::int AS active,
        COUNT(*) FILTER (WHERE status = 'active' AND until_date < $2::date)::int AS overdue
      FROM unit_reservations WHERE owner_user_id IS NOT DISTINCT FROM $1`, [ownerUserIdForStaff(staff), limaDayKey(new Date())]);
    return { items: items.map((row) => withOverdue(row)), counts: counts[0] || { active: 0, overdue: 0 } };
  }

  /** Equipos reservables: unidades (no accesorios) en inventario o publicadas, sin vender ni ocultar. */
  async searchProducts(staff: StaffPayload, q: string) {
    await ensureReservationsTable(this.db);
    const term = String(q ?? '').trim().slice(0, 100);
    if (term.length < 2) return { items: [] as any[] };
    const like = `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
    const rows = await this.rows(`SELECT s.id, s.sku, s.title, s.status, s.price,
        EXISTS (SELECT 1 FROM unit_reservations r WHERE r.staged_id = s.id AND r.status = 'active') AS reserved
      FROM staged_products s
      WHERE s.owner_user_id IS NOT DISTINCT FROM $1 AND s.status NOT IN ('sold', 'hidden')
        AND COALESCE(s.category, '') <> 'accesorios' AND COALESCE(s.stock, 0) <= 1
        AND (s.title ILIKE $2 ESCAPE '\\' OR s.sku ILIKE $2 ESCAPE '\\')
      ORDER BY s.updated_at DESC LIMIT 20`, [ownerUserIdForStaff(staff), like]);
    return { items: rows };
  }

  async create(staff: StaffPayload, body: any) {
    await ensureReservationsTable(this.db);
    const stagedId = String(body?.stagedId || '').trim();
    if (!UUID.test(stagedId)) throw new BadRequestException('Elige el equipo a reservar desde la búsqueda.');
    const customerName = text(body?.customerName, 'El cliente', 120);
    const customerContact = contact(body?.customerContact);
    const deposit = amount(body?.amount);
    const { from, until } = dates(body?.fromDate, body?.untilDate);
    const note = text(body?.note, 'La nota', 500);
    const owner = ownerUserIdForStaff(staff);

    return this.db.transaction(async (mgr) => {
      const staged = (await this.rows(`SELECT id, sku, title, status, category, stock, owner_user_id, notes FROM staged_products WHERE id = $1 FOR UPDATE`, [stagedId], mgr))[0];
      if (!staged) throw new NotFoundException('Equipo no encontrado.');
      const stagedOwner = staged.owner_user_id === null || staged.owner_user_id === undefined ? null : Number(staged.owner_user_id);
      if (stagedOwner !== owner) throw new UnauthorizedException();
      const status = String(staged.status || '').toLowerCase();
      if (status === 'sold' || status === 'hidden') throw new BadRequestException('Este equipo ya no está disponible para reservar.');
      if (String(staged.category || '').toLowerCase() === 'accesorios') throw new BadRequestException('Los accesorios no se reservan por unidad.');
      // Una ficha con varias unidades (p. ej. sellados con stock 3) no identifica un equipo concreto.
      if (Number(staged.stock || 0) > 1) throw new BadRequestException('Esta ficha agrupa varias unidades; sepárala en el inventario para reservar un equipo concreto.');

      let wasPublished = false;
      if (status === 'published') {
        const notes = parseNotes(staged.notes);
        const product = (await this.rows(`SELECT id, stock FROM products WHERE sku = $1 LIMIT 1`, [staged.sku], mgr))[0];
        const grouped = (Array.isArray(notes?.linkedSkus) && notes.linkedSkus.length > 0) || !!notes?.linkedMainSku || Number(product?.stock || 0) > 1;
        if (grouped) throw new BadRequestException('Este equipo está publicado junto con otras unidades. Despublícalo desde Catálogo antes de reservarlo.');
        // Igual que "Despublicar": sale del catálogo y vuelve al inventario, donde queda en espera.
        if (product) await mgr.query(`UPDATE catalog_public SET is_published = false WHERE product_id = $1`, [product.id]);
        await mgr.query(`UPDATE staged_products SET status = 'draft', updated_at = now() WHERE id = $1`, [stagedId]);
        wasPublished = true;
      }

      try {
        const rows = await this.rows(`INSERT INTO unit_reservations (staged_id, sku, product_title, customer_name, customer_contact, deposit_amount,
            from_date, until_date, note, was_published, owner_user_id, created_by)
          VALUES ($1,$2,$3,$4,$5,$6,$7::date,$8::date,$9,$10,$11,$12) RETURNING ${RESERVATION_COLUMNS}`,
          [stagedId, staged.sku || null, staged.title || staged.sku || 'Equipo', customerName, customerContact, deposit, from, until, note, wasPublished, owner, Number(staff.sub) || null], mgr);
        return withOverdue(rows[0]);
      } catch (error: any) {
        if (String(error?.code) === '23505') throw new BadRequestException('Este equipo ya tiene una reserva activa.');
        throw error;
      }
    });
  }

  async update(staff: StaffPayload, id: string, body: any) {
    await ensureReservationsTable(this.db);
    const current = await this.load(staff, id);
    if (current.status !== 'active') throw new BadRequestException('Solo se puede editar una reserva activa.');
    const has = (key: string) => body && Object.prototype.hasOwnProperty.call(body, key);
    const sets: string[] = [];
    const params: unknown[] = [id];
    const set = (column: string, value: unknown, cast = '') => { params.push(value); sets.push(`${column} = $${params.length}${cast}`); };
    if (has('customerName')) set('customer_name', text(body.customerName, 'El cliente', 120));
    if (has('customerContact')) set('customer_contact', contact(body.customerContact));
    if (has('amount')) set('deposit_amount', amount(body.amount));
    if (has('note')) set('note', text(body.note, 'La nota', 500));
    if (has('untilDate') || has('fromDate')) {
      const { from, until } = dates(has('fromDate') ? body.fromDate : current.from_date, has('untilDate') ? body.untilDate : current.until_date, { keepUntil: current.until_date });
      set('from_date', from, '::date');
      set('until_date', until, '::date');
    }
    if (!sets.length) return withOverdue(current);
    // Solo si sigue activa: una venta o cancelación simultánea pudo cerrarla tras la lectura.
    const rows = await this.rows(`UPDATE unit_reservations SET ${sets.join(', ')}, updated_at = now() WHERE id = $1 AND status = 'active' RETURNING ${RESERVATION_COLUMNS}`, params);
    if (!rows[0]) throw new BadRequestException('La reserva ya no está activa.');
    return withOverdue(rows[0]);
  }

  /** Cancelar libera el equipo: queda en inventario y se puede volver a publicar o vender. */
  async cancel(staff: StaffPayload, id: string) {
    await ensureReservationsTable(this.db);
    const current = await this.load(staff, id);
    if (current.status !== 'active') throw new BadRequestException('La reserva ya no está activa.');
    const rows = await this.rows(`UPDATE unit_reservations SET status = 'cancelled', closed_at = now(), updated_at = now() WHERE id = $1 AND status = 'active' RETURNING ${RESERVATION_COLUMNS}`, [id]);
    if (!rows[0]) throw new BadRequestException('La reserva ya no está activa.');
    return withOverdue(rows[0]);
  }
}
