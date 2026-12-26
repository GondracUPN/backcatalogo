import { withCommercialSkus } from '../../utils/accessory-sku';
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { whatsappAlertsConfig } from '../cart/whatsapp-alerts.service';
import { limaDayKey, reminderMessage, ReminderKind } from './appointment-time';

/** Recordatorios de citas por GREEN-API hacia el teléfono de alertas de Macsomenos (no al cliente). */
@Injectable()
export class AppointmentRemindersService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AppointmentRemindersService.name);
  private timer?: ReturnType<typeof setInterval>;
  private running = false;
  private stopped = false;
  private pausedUntil = 0;

  constructor(private readonly db: DataSource) {}

  onModuleInit() {
    if (!whatsappAlertsConfig()) return;
    this.logger.log('Recordatorios de citas por WhatsApp habilitados.');
    this.timer = setInterval(() => this.kick(), 60000);
    this.timer.unref();
    this.kick();
  }

  onModuleDestroy() {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
  }

  kick() {
    void this.drain().catch(() => this.logger.warn('No se pudieron procesar los recordatorios de citas; se reintentará.'));
  }

  async drain() {
    const config = whatsappAlertsConfig();
    if (!config || this.running || this.stopped || Date.now() < this.pausedUntil) return;
    this.running = true;
    try {
      const table = await this.db.query(`SELECT to_regclass('public.appointments') AS name`);
      if (!table[0]?.name) return;
      for (let i = 0; i < 10 && !this.stopped; i += 1) {
        const result = await this.db.query(`WITH next_reminder AS (
          SELECT a.id, k.kind FROM appointments a
          CROSS JOIN (VALUES ('day_before'), ('same_day')) AS k(kind)
          WHERE a.status = 'scheduled' AND a.owner_user_id IS NULL
            AND a.reminders->k.kind->>'state' IN ('pending', 'processing')
            AND (a.reminders->k.kind->>'dueAt')::timestamptz <= now()
          ORDER BY (a.reminders->k.kind->>'dueAt')::timestamptz, a.id
          FOR UPDATE OF a SKIP LOCKED LIMIT 1
        ) UPDATE appointments a SET reminders = jsonb_set(a.reminders, ARRAY[n.kind],
          (a.reminders->n.kind) || jsonb_build_object(
            'state', 'processing',
            'attempts', COALESCE((a.reminders->n.kind->>'attempts')::integer, 0) + 1,
            'dueAt', now() + interval '90 seconds'))
        FROM next_reminder n WHERE a.id = n.id
        RETURNING a.id, n.kind AS kind, a.scheduled_at, a.customer_name, a.customer_contact, a.product_title, a.sku, a.note,
          a.appointment_type, a.delivery_location, a.reminders->n.kind AS reminder`);
        const rows = Array.isArray(result[0]) ? result[0] : result;
        if (!rows[0]) break;
        // El aviso lleva el código comercial; si no se puede consultar, sale con el SKU guardado.
        const [row] = await withCommercialSkus((sql, params) => this.db.query(sql, params), [rows[0]]).catch(() => [rows[0]]);
        const kind = row.kind as ReminderKind;
        const attempts = Number(row.reminder.attempts);
        if (new Date(row.scheduled_at).getTime() <= Date.now()) {
          await this.finish(row.id, kind, attempts, { state: 'skipped', reason: 'la cita ya pasó' });
          continue;
        }
        // Worker atrasado: el día de la cita "MAÑANA" ya no es cierto.
        if (kind === 'day_before' && limaDayKey(new Date()) >= limaDayKey(new Date(row.scheduled_at))) {
          await this.finish(row.id, kind, attempts, { state: 'skipped', reason: 'la cita es hoy' });
          continue;
        }
        let failure: string | null = null;
        let providerMessageId: string | null = null;
        let retryAfter = 0;
        try {
          const response = await fetch(`${config.origin}/waInstance${config.instanceId}/sendMessage/${config.token}`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ chatId: `${config.phone}@c.us`, message: reminderMessage(kind, row, this.panelUrl()), linkPreview: false }),
            redirect: 'error',
            signal: AbortSignal.timeout(8000),
          });
          const body: any = await response.json();
          if (response.ok && typeof body?.idMessage === 'string' && body.idMessage.trim()) {
            providerMessageId = body.idMessage.slice(0, 200);
          } else {
            failure = `WhatsApp proveedor HTTP ${response.status}`;
            const seconds = Number(response.headers.get('retry-after'));
            if (Number.isFinite(seconds) && seconds > 0) retryAfter = seconds;
          }
        } catch {
          // Las excepciones de fetch pueden incluir la URL con la clave privada.
          failure = 'No se pudo confirmar la aceptación del aviso';
        }
        const delay = Math.max(retryAfter, Math.min(3600, 15 * 2 ** Math.min(attempts, 8)));
        await this.finish(row.id, kind, attempts, failure ? {
          state: 'pending', lastError: failure, dueAt: new Date(Date.now() + delay * 1000).toISOString(),
        } : {
          // idMessage confirma aceptación por GREEN-API, no entrega al teléfono.
          state: 'accepted', lastError: null, providerMessageId, acceptedAt: new Date().toISOString(),
        });
        if (failure) {
          this.logger.warn('Recordatorio de cita pendiente; se reintentará automáticamente.');
          if (retryAfter) this.pausedUntil = Date.now() + retryAfter * 1000;
          break;
        }
      }
    } finally {
      this.running = false;
    }
  }

  private finish(id: string, kind: ReminderKind, attempts: number, patch: Record<string, unknown>) {
    return this.db.query(`UPDATE appointments SET reminders = jsonb_set(reminders, ARRAY[$2::text], (reminders->$2::text) || $3::jsonb)
      WHERE id = $1 AND reminders->$2::text->>'state' = 'processing'
        AND (reminders->$2::text->>'attempts')::integer = $4`, [id, kind, JSON.stringify(patch), attempts]);
  }

  private panelUrl() {
    try {
      const url = new URL(process.env.WHATSAPP_PANEL_URL || 'https://www.macsomenos.com/servmacso10/solicitudes');
      if (url.protocol === 'https:' && !url.username && !url.password) return url.href;
    } catch { /* usar el panel por defecto */ }
    return 'https://www.macsomenos.com/servmacso10/solicitudes';
  }
}
