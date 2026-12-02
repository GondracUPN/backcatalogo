// Lima es UTC-5 fijo (sin horario de verano).
const LIMA_OFFSET_MS = 5 * 3600 * 1000;
const DAYS = ['dom', 'lun', 'mar', 'mié', 'jue', 'vie', 'sáb'];

export type ReminderKind = 'day_before' | 'same_day';
export type ReminderState = {
  state: 'pending' | 'processing' | 'accepted' | 'skipped';
  dueAt: string;
  attempts: number;
  lastError: string | null;
  providerMessageId: string | null;
  acceptedAt?: string;
  reason?: string;
};
export type Reminders = Record<ReminderKind, ReminderState>;

function limaParts(date: Date) {
  const d = new Date(date.getTime() - LIMA_OFFSET_MS);
  return { y: d.getUTCFullYear(), m: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), min: d.getUTCMinutes(), dow: d.getUTCDay() };
}

const pad = (n: number) => String(n).padStart(2, '0');

/** "15:30" en hora de Lima. */
export function limaTime(date: Date) {
  const p = limaParts(date);
  return `${pad(p.h)}:${pad(p.min)}`;
}

/** "jue 27/11" en hora de Lima. */
export function limaDay(date: Date) {
  const p = limaParts(date);
  return `${DAYS[p.dow]} ${pad(p.d)}/${pad(p.m + 1)}`;
}

/** 09:00 de Lima del día de la cita y del día anterior. */
export function reminderMoments(scheduledAt: Date) {
  const p = limaParts(scheduledAt);
  return {
    sameDay: new Date(Date.UTC(p.y, p.m, p.d, 9 + 5, 0, 0)),
    dayBefore: new Date(Date.UTC(p.y, p.m, p.d - 1, 9 + 5, 0, 0)),
  };
}

/** Clave AAAA-MM-DD del día de Lima (comparable como texto). */
export function limaDayKey(date: Date) {
  const p = limaParts(date);
  return `${p.y}-${pad(p.m + 1)}-${pad(p.d)}`;
}

/** Ambos recordatorios omitidos (p. ej. citas de vendedores independientes: los avisos son solo para Macsomenos). */
export function skippedReminders(scheduledAt: Date, reason: string): Reminders {
  const { sameDay, dayBefore } = reminderMoments(scheduledAt);
  const base = { attempts: 0, lastError: null, providerMessageId: null, state: 'skipped' as const, reason };
  return { day_before: { ...base, dueAt: dayBefore.toISOString() }, same_day: { ...base, dueAt: sameDay.toISOString() } };
}

/** Estado inicial de ambos recordatorios. Lanza Error('PAST') si la cita ya pasó. */
export function computeReminders(scheduledAt: Date, now: Date = new Date()): Reminders {
  if (scheduledAt.getTime() <= now.getTime()) throw new Error('PAST');
  const { sameDay, dayBefore } = reminderMoments(scheduledAt);
  const base = { attempts: 0, lastError: null, providerMessageId: null };
  const pending = (due: Date): ReminderState => ({ ...base, state: 'pending', dueAt: new Date(Math.max(due.getTime(), now.getTime())).toISOString() });
  const skipped = (due: Date, reason: string): ReminderState => ({ ...base, state: 'skipped', dueAt: due.toISOString(), reason });
  // Si ya es el día de la cita en Lima, "MAÑANA" sería falso: el aviso del día anterior se omite.
  const sameLimaDay = limaDayKey(now) === limaDayKey(scheduledAt);
  const dayBeforeState = sameLimaDay ? skipped(dayBefore, 'la cita es hoy') : pending(dayBefore);
  // Cita antes de las 9:00: el aviso del mismo día llegaría tarde, salvo que la cita sea hoy (se avisa ya).
  const sameDayUseful = sameDay.getTime() < scheduledAt.getTime();
  const sameDayState = sameDayUseful ? pending(sameDay) : sameLimaDay ? pending(now) : skipped(sameDay, 'cita antes de las 9:00');
  return { day_before: dayBeforeState, same_day: sameDayState };
}

export function skipPending(reminders: Partial<Reminders> | null | undefined, reason: string): Reminders {
  const out: any = { ...(reminders || {}) };
  for (const kind of ['day_before', 'same_day'] as ReminderKind[]) {
    const current = out[kind];
    if (current && (current.state === 'pending' || current.state === 'processing')) out[kind] = { ...current, state: 'skipped', reason };
  }
  return out;
}

export function reminderMessage(kind: ReminderKind, a: { scheduled_at: Date | string; customer_name?: string | null; customer_contact: string; product_title: string; sku?: string | null; note?: string | null; appointment_type?: string | null; delivery_location?: string | null }, panelUrl: string) {
  const when = new Date(a.scheduled_at);
  const head = kind === 'same_day'
    ? `📅 Recordatorio: cita HOY a las ${limaTime(when)}`
    : `📅 Recordatorio: cita MAÑANA (${limaDay(when)}) a las ${limaTime(when)}`;
  const contact = String(a.customer_contact || '');
  const lines = [
    head,
    `Cliente: ${a.customer_name?.trim() || '-'}`,
    contact.startsWith('@') ? `Usuario WhatsApp: ${contact}` : `Número: ${contact}`,
    `Producto: ${a.product_title}`,
    `SKU: ${a.sku?.trim() || '-'}`,
  ];
  if (a.appointment_type === 'entrega') lines.push(`Tipo: Entrega en ${a.delivery_location?.trim() || '-'}`);
  else if (a.appointment_type === 'almacen') lines.push('Tipo: Cita en almacén');
  if (a.note?.trim()) lines.push(`Nota: ${a.note.trim()}`);
  lines.push(panelUrl);
  return lines.join('\n');
}
