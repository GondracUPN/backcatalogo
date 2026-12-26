import 'reflect-metadata';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { computeReminders, reminderMessage, skipPending } from '../modules/appointments/appointment-time';
import { AppointmentsService, outcomeSummary } from '../modules/appointments/appointments.service';
import { AppointmentRemindersService } from '../modules/appointments/appointment-reminders.service';
import { APPOINTMENTS_DDL } from '../modules/appointments/appointments.schema';

// Lima = UTC-5: 2026-11-26T10:00 Lima = 15:00Z.
const lima = (iso: string) => new Date(`${iso}-05:00`);

function pure() {
  const now = lima('2026-11-26T10:00:00');
  // Pasado mañana: ambos pendientes en su hora.
  let r = computeReminders(lima('2026-11-28T15:30:00'), now);
  assert.equal(r.day_before.state, 'pending');
  assert.equal(r.day_before.dueAt, lima('2026-11-27T09:00:00').toISOString());
  assert.equal(r.same_day.dueAt, lima('2026-11-28T09:00:00').toISOString());
  // Mañana tras las 9: day_before ya venció, vence ya; same_day mañana 9:00.
  r = computeReminders(lima('2026-11-27T15:30:00'), now);
  assert.equal(r.day_before.state, 'pending');
  assert.equal(r.day_before.dueAt, now.toISOString());
  assert.equal(r.same_day.dueAt, lima('2026-11-27T09:00:00').toISOString());
  // Hoy tras las 9: same_day vence ya, day_before saltado.
  r = computeReminders(lima('2026-11-26T15:30:00'), now);
  assert.equal(r.same_day.state, 'pending');
  assert.equal(r.same_day.dueAt, now.toISOString());
  assert.equal(r.day_before.state, 'skipped');
  // Cita antes de las 9:00: sin aviso del mismo día.
  r = computeReminders(lima('2026-11-28T08:00:00'), now);
  assert.equal(r.same_day.state, 'skipped');
  assert.equal(r.day_before.state, 'pending');
  // Mismo día de Lima: nunca "MAÑANA". Cita hoy 15:00 creada a las 08:00.
  r = computeReminders(lima('2026-11-26T15:00:00'), lima('2026-11-26T08:00:00'));
  assert.equal(r.day_before.state, 'skipped');
  assert.equal(r.same_day.state, 'pending');
  assert.equal(r.same_day.dueAt, lima('2026-11-26T09:00:00').toISOString());
  // Cita hoy 08:30 creada a las 07:00: se avisa ya (HOY), no el día anterior.
  r = computeReminders(lima('2026-11-26T08:30:00'), lima('2026-11-26T07:00:00'));
  assert.equal(r.day_before.state, 'skipped');
  assert.equal(r.same_day.state, 'pending');
  assert.equal(r.same_day.dueAt, lima('2026-11-26T07:00:00').toISOString());
  // Cita pasado la medianoche creada el día anterior: "MAÑANA" sigue siendo cierto.
  r = computeReminders(lima('2026-11-27T00:30:00'), lima('2026-11-26T23:00:00'));
  assert.equal(r.day_before.state, 'pending');
  // Cita pasada.
  assert.throws(() => computeReminders(lima('2026-11-26T09:00:00'), now), /PAST/);
  // Cancelar salta pendientes pero respeta enviados.
  const sent = { ...computeReminders(lima('2026-11-28T15:30:00'), now) };
  sent.day_before = { ...sent.day_before, state: 'accepted' };
  const skipped = skipPending(sent, 'cita cancelada');
  assert.equal(skipped.day_before.state, 'accepted');
  assert.equal(skipped.same_day.state, 'skipped');
  // Mensaje.
  const base = { scheduled_at: lima('2026-11-27T15:30:00'), customer_name: 'Ana', customer_contact: '987654321', product_title: 'MacBook Air M2', sku: 'MS-123', note: 'Trae DNI' };
  const tomorrow = reminderMessage('day_before', base, 'https://x.test/panel');
  for (const part of ['MAÑANA', '15:30', 'Ana', 'Número: 987654321', 'Producto: MacBook Air M2', 'SKU: MS-123', 'Nota: Trae DNI', 'https://x.test/panel']) assert.ok(tomorrow.includes(part), part);
  const today = reminderMessage('same_day', { ...base, customer_name: null, customer_contact: '@ana.mac', sku: null, note: null }, 'u');
  for (const part of ['HOY', 'Usuario WhatsApp: @ana.mac', 'SKU: -', 'Producto: MacBook Air M2']) assert.ok(today.includes(part), part);
  assert.ok(reminderMessage('same_day', { ...base, appointment_type: 'entrega', delivery_location: 'Miraflores, Av. Larco 123' }, 'u').includes('Tipo: Entrega en Miraflores, Av. Larco 123'));
  assert.ok(reminderMessage('same_day', { ...base, appointment_type: 'almacen' }, 'u').includes('Tipo: Cita en almacén'));

  // Porcentajes: denominador = compra hecha + no compró + no respondió; el resto no cuenta.
  const summary = outcomeSummary({ purchased: 3, no_purchase: 2, no_response: 1, done: 4, scheduled: 9, cancelled: 5 });
  assert.equal(summary.withOutcome, 6);
  assert.deepEqual(summary.outcomes.purchased, { count: 3, percent: 50 });
  assert.deepEqual(summary.outcomes.no_purchase, { count: 2, percent: 33.3 });
  assert.deepEqual(summary.outcomes.no_response, { count: 1, percent: 16.7 });
  assert.equal(summary.conversionRate, 50);
  assert.equal(summary.legacyDone, 4);
  assert.equal(summary.scheduled, 9);
  assert.equal(summary.cancelled, 5);
  // Sin resultados: 0 %, nunca NaN; valores basura cuentan como 0.
  const empty = outcomeSummary({ scheduled: 2, purchased: 'x' as any, no_purchase: -3 });
  assert.equal(empty.withOutcome, 0);
  assert.deepEqual(empty.outcomes.purchased, { count: 0, percent: 0 });
  assert.equal(empty.conversionRate, 0);
  assert.equal(outcomeSummary({ purchased: 1 }).conversionRate, 100);
}

async function main() {
  pure();
  const pg = new PGlite();
  const originalFetch = globalThis.fetch;
  const keys = ['GREEN_API_URL', 'GREEN_API_INSTANCE_ID', 'GREEN_API_TOKEN', 'WHATSAPP_ALERT_PHONE', 'WHATSAPP_PANEL_URL', 'MACSO_TEST_DATABASE_URL'] as const;
  const env = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const calls: any[] = [];
  let status = 200;
  let body: any = { idMessage: 'appt-id' };
  let failNetwork = false;
  globalThis.fetch = (async (url: string, init: any) => {
    assert.equal(url, 'https://api.green-api.com/waInstance123456/sendMessage/test-secret');
    calls.push(JSON.parse(init.body));
    if (failNetwork) throw new Error('sensitive URL: test-secret');
    return { ok: status === 200, status, json: async () => body, headers: { get: () => '' } };
  }) as any;
  const query = async (sql: string, params: any[] = []) => {
    const result = await pg.query(sql, params);
    return /^\s*WITH next_reminder/.test(sql) ? [result.rows, result.affectedRows] : result.rows;
  };
  const db = { query } as any;
  const service = new AppointmentsService(db);
  const reminders = new AppointmentRemindersService(db);
  const admin: any = { sub: 1, role: 'ADMIN' };
  const seller: any = { sub: 7, role: 'VENDEDOR' };
  const inDays = (days: number, hhmm = '15:30') => {
    const d = new Date(Date.now() - 5 * 3600 * 1000 + days * 86400000);
    return `${d.toISOString().slice(0, 10)}T${hhmm}:00`;
  };
  const makeDue = (id: string, kind: string) => query(`UPDATE appointments SET reminders = jsonb_set(reminders, '{${kind},dueAt}', to_jsonb((now() - interval '1 second')::text)) WHERE id = $1`, [id]);
  const reminder = async (id: string, kind: string) => ((await query(`SELECT reminders->'${kind}' AS r FROM appointments WHERE id = $1`, [id])) as any)[0].r;
  try {
    delete process.env.MACSO_TEST_DATABASE_URL;
    process.env.GREEN_API_URL = 'https://api.green-api.com';
    process.env.GREEN_API_INSTANCE_ID = '123456';
    process.env.GREEN_API_TOKEN = 'test-secret';
    process.env.WHATSAPP_ALERT_PHONE = '+51 976 283 856';
    delete process.env.WHATSAPP_PANEL_URL;
    await reminders.drain(); // Tabla aún no creada.
    assert.equal(calls.length, 0);
    // Los índices de la migración no requieren extensiones; gen_random_uuid existe en PGlite.
    for (const sql of APPOINTMENTS_DDL) await pg.exec(sql);

    // Validaciones.
    const input = { customerName: 'Ana', customerContact: '987 654 321', productTitle: 'MacBook Air M2', sku: 'MS-123', scheduledAt: inDays(3), note: 'nota' };
    await assert.rejects(() => service.create(admin, { ...input, customerContact: '' }), /obligatorio/);
    await assert.rejects(() => service.create(admin, { ...input, customerContact: '123' }), /dígitos/);
    await assert.rejects(() => service.create(admin, { ...input, productTitle: ' ' }), /obligatorio/);
    await assert.rejects(() => service.create(admin, { ...input, scheduledAt: 'mañana' }), /ISO/);
    await assert.rejects(() => service.create(admin, { ...input, productId: 'x' }), /productId/);
    await assert.rejects(() => service.create(admin, { ...input, note: 'x'.repeat(501) }), /500/);
    await assert.rejects(() => service.create(admin, { ...input, scheduledAt: inDays(-1) }), /pasado/);

    const created = await service.create(admin, input);
    assert.equal(created.customer_contact, '987654321');
    assert.equal(created.reminders.day_before.state, 'pending');
    const withUser = await service.create(admin, { ...input, customerContact: '@Ana.Mac' });
    assert.equal(withUser.customer_contact, '@ana.mac');
    assert.equal(created.owner_user_id, null);

    // Tipo de cita: almacén por defecto; entrega exige lugar; al volver a almacén se descarta el lugar.
    assert.equal(created.appointment_type, 'almacen');
    assert.equal(created.delivery_location, null);
    await assert.rejects(() => service.create(admin, { ...input, appointmentType: 'otro' }), /tipo de cita/);
    await assert.rejects(() => service.create(admin, { ...input, appointmentType: 'entrega', deliveryLocation: ' ' }), /lugar de entrega/);
    const delivery = await service.create(admin, { ...input, appointmentType: 'entrega', deliveryLocation: 'Miraflores, Av. Larco 123' });
    assert.equal(delivery.appointment_type, 'entrega');
    assert.equal(delivery.delivery_location, 'Miraflores, Av. Larco 123');
    const relocated = await service.update(admin, delivery.id, { deliveryLocation: 'San Isidro' });
    assert.equal(relocated.delivery_location, 'San Isidro');
    const backToStore = await service.update(admin, delivery.id, { appointmentType: 'almacen' });
    assert.equal(backToStore.appointment_type, 'almacen');
    assert.equal(backToStore.delivery_location, null);
    await pg.query('DELETE FROM appointments WHERE id = $1', [delivery.id]); // no altera los conteos siguientes

    // Alcance por dueño.
    const mine = await service.create(seller, input);
    assert.equal(mine.owner_user_id, 7);
    assert.equal((await service.list(seller, {})).items.length, 1);
    assert.equal((await service.list(admin, {})).items.length, 2);
    await assert.rejects(() => service.update(seller, created.id, { note: 'x' }), /no encontrada/);
    await assert.rejects(() => service.changeStatus(seller, created.id, { status: 'purchased' }), /no encontrada/);

    // Nada vence todavía.
    await reminders.drain();
    assert.equal(calls.length, 0);

    // Envío del día anterior: producto, SKU y número en el mensaje; destino = teléfono propio.
    await makeDue(created.id, 'day_before');
    await makeDue(withUser.id, 'day_before');
    await makeDue(mine.id, 'day_before');
    await Promise.all([reminders.drain(), reminders.drain(), new AppointmentRemindersService(db).drain()]);
    assert.equal(calls.length, 2, 'reclamo exclusivo y un mensaje por cita; el vendedor independiente no avisa a Macsomenos');
    assert.equal(mine.reminders.day_before.state, 'skipped');
    assert.equal(mine.reminders.same_day.state, 'skipped');
    assert.ok(calls.every((c) => c.chatId === '51976283856@c.us'));
    const msg = calls.find((c) => c.message.includes('987654321')).message;
    for (const part of ['MAÑANA', 'Producto: MacBook Air M2', 'SKU: MS-123', 'Número: 987654321', '/servmacso10/solicitudes']) assert.ok(msg.includes(part), part);
    assert.ok(calls.some((c) => c.message.includes('Usuario WhatsApp: @ana.mac')));
    assert.equal((await reminder(created.id, 'day_before')).state, 'accepted');
    assert.equal((await reminder(created.id, 'day_before')).providerMessageId, 'appt-id');
    assert.equal((await reminder(created.id, 'same_day')).state, 'pending');
    await new AppointmentRemindersService(db).drain();
    assert.equal(calls.length, 2, 'no repite');

    // Fallos: reintento con backoff, sin filtrar el token.
    await makeDue(created.id, 'same_day');
    failNetwork = true;
    await reminders.drain();
    const failed = await reminder(created.id, 'same_day');
    assert.equal(failed.state, 'pending');
    assert.ok(!JSON.stringify(failed).includes('test-secret'));
    assert.ok(new Date(failed.dueAt).getTime() > Date.now());
    await reminders.drain();
    assert.equal(calls.length, 3, 'espera el backoff');
    failNetwork = false;
    await makeDue(created.id, 'same_day');
    await reminders.drain();
    assert.equal((await reminder(created.id, 'same_day')).state, 'accepted');
    assert.ok(calls[calls.length - 1].message.includes('HOY'));

    // Recupera un proceso interrumpido.
    await makeDue(withUser.id, 'same_day');
    await query(`UPDATE appointments SET reminders = jsonb_set(reminders,'{same_day,state}','"processing"') WHERE id = $1`, [withUser.id]);
    await reminders.drain();
    assert.equal((await reminder(withUser.id, 'same_day')).state, 'accepted');

    // Reprogramar recalcula y resetea estados.
    const moved = await service.update(admin, created.id, { scheduledAt: inDays(5, '11:00') });
    assert.equal(moved.reminders.day_before.state, 'pending');
    assert.equal(moved.reminders.same_day.state, 'pending');
    assert.equal(moved.reminders.day_before.attempts, 0);
    assert.equal(moved.reminders.day_before.providerMessageId, null);
    await assert.rejects(() => service.update(admin, created.id, { scheduledAt: inDays(-2) }), /pasado/);

    // Cancelar salta pendientes y ya no se envía.
    const toCancel = await service.create(admin, { ...input, scheduledAt: inDays(8) });
    const cancelled = await service.changeStatus(admin, toCancel.id, { status: 'cancelled' });
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.reminders.same_day.state, 'skipped');
    assert.equal(cancelled.reminders.day_before.state, 'skipped');
    await assert.rejects(() => service.changeStatus(admin, created.id, { status: 'done' }), /resultado/, '"Realizada" ya no se asigna');
    await assert.rejects(() => service.changeStatus(admin, created.id, { status: 'otro' }), /Estado no válido/);
    const done = await service.changeStatus(admin, created.id, { status: 'purchased' });
    assert.equal(done.status, 'purchased');
    assert.equal(done.reminders.same_day.state, 'skipped');
    assert.equal(done.reminders.same_day.reason, 'compra hecha');
    const before = calls.length;
    await makeDue(created.id, 'same_day');
    await makeDue(toCancel.id, 'same_day');
    await reminders.drain();
    assert.equal(calls.length, before, 'citas canceladas o realizadas no avisan');
    await assert.rejects(() => service.update(admin, created.id, { scheduledAt: inDays(6) }), /agendada/);

    // Sin configuración o en pruebas de BD: quedan pendientes y no falla nada.
    const pendingAppt = await service.create(admin, { ...input, scheduledAt: inDays(4) });
    await makeDue(pendingAppt.id, 'day_before');
    process.env.MACSO_TEST_DATABASE_URL = 'postgres://test@localhost/test';
    await new AppointmentRemindersService(db).drain();
    delete process.env.MACSO_TEST_DATABASE_URL;
    const savedToken = process.env.GREEN_API_TOKEN;
    delete process.env.GREEN_API_TOKEN;
    await new AppointmentRemindersService(db).drain();
    process.env.GREEN_API_TOKEN = savedToken;
    assert.equal(calls.length, before);
    assert.equal((await reminder(pendingAppt.id, 'day_before')).state, 'pending');

    // Cita que ya pasó antes de enviar: se salta.
    await query(`UPDATE appointments SET scheduled_at = now() - interval '1 minute' WHERE id = $1`, [pendingAppt.id]);
    await reminders.drain();
    assert.equal(calls.length, before);
    assert.equal((await reminder(pendingAppt.id, 'day_before')).state, 'skipped');
    // Buscador de productos: incluye publicados, excluye vendidos/ocultos, escapa comodines y respeta el dueño.
    await pg.exec(`CREATE TABLE staged_products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku text, title text, status text, category text, notes text, owner_user_id int NULL, updated_at timestamptz DEFAULT now());
      CREATE TABLE products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku text UNIQUE);
      INSERT INTO products (sku) VALUES ('PUB-1');
      INSERT INTO staged_products (sku, title, status, owner_user_id) VALUES
        ('DRAFT-1', 'MacBook Air borrador', 'draft', NULL), ('PUB-1', 'MacBook Pro publicada', 'published', NULL),
        ('SOLD-1', 'MacBook vendida', 'sold', NULL), ('HID-1', 'MacBook oculta', 'hidden', NULL),
        ('PCT-1', 'Cargador 100% original', 'draft', NULL), ('OTHER-1', 'MacBook del vendedor', 'draft', 7)`);
    const found = (await service.searchProducts(admin, 'macbook')).items;
    assert.deepEqual(found.map((i: any) => i.sku).sort(), ['DRAFT-1', 'PUB-1']);
    assert.ok(found.find((i: any) => i.sku === 'PUB-1').catalog_product_id);
    assert.equal(found.find((i: any) => i.sku === 'DRAFT-1').catalog_product_id, null);
    assert.deepEqual((await service.searchProducts(admin, '100%')).items.map((i: any) => i.sku), ['PCT-1']);
    assert.equal((await service.searchProducts(admin, '%%')).items.length, 0, 'el comodín no coincide con todo');
    assert.deepEqual((await service.searchProducts(seller, 'macbook')).items.map((i: any) => i.sku), ['OTHER-1']);
    assert.equal((await service.searchProducts(admin, 'm')).items.length, 0);
    // Accesorios: el lote 509 es interno; se busca, se muestra y se agenda como ACC-16.
    await pg.exec(`INSERT INTO staged_products (sku, title, status, category, notes) VALUES
      ('acc-lot-509', 'Cable USB-C', 'published', 'accesorios', '{"tipo":"accesorios","accessoryCode":16}'),
      ('acc-lot-16', 'Hub USB', 'published', 'accesorios', '{"accessoryCode":7}')`);
    for (const term of ['ACC-16', 'acc 16', 'acc16', 'SKU ACC-16', 'cable']) {
      assert.deepEqual((await service.searchProducts(admin, term)).items.map((i: any) => i.sku), ['ACC-16'], term);
    }
    assert.equal((await service.searchProducts(admin, '509')).items.length, 0, 'el número de lote no es un código');
    const oldAccessory = await service.create(admin, { ...input, sku: 'acc-lot-509', scheduledAt: inDays(2) });
    assert.equal((await service.list(admin, {})).items.find((i: any) => i.id === oldAccessory.id).sku, 'ACC-16', 'las citas ya guardadas también');
    await query(`DELETE FROM appointments WHERE id = $1`, [oldAccessory.id]);

    // Listado: agendadas desde hace 7 días; vencidas viejas fuera, realizadas más recientes primero.
    const oldOne = await service.create(admin, { ...input, scheduledAt: inDays(1) });
    await query(`UPDATE appointments SET scheduled_at = now() - interval '30 days' WHERE id = $1`, [oldOne.id]);
    const listed = (await service.list(admin, {})).items;
    assert.ok(!listed.some((i: any) => i.id === oldOne.id));
    assert.ok(listed.every((i: any, n: number) => n === 0 || new Date(listed[n - 1].scheduled_at) <= new Date(i.scheduled_at)));
    assert.ok((await service.list(admin, { status: 'all' })).items.some((i: any) => i.id === oldOne.id));

    // Worker atrasado: day_before pendiente procesado el día de la cita se omite sin enviar.
    const late = await service.create(admin, { ...input, scheduledAt: inDays(3) });
    await query(`UPDATE appointments SET scheduled_at = now() + interval '2 minutes' WHERE id = $1`, [late.id]);
    await makeDue(late.id, 'day_before');
    const beforeLate = calls.length;
    await reminders.drain();
    assert.equal(calls.length, beforeLate, 'sin fetch');
    assert.equal((await reminder(late.id, 'day_before')).state, 'skipped');
    // Resultados de cita: cada uno omite avisos pendientes, se puede corregir y el worker no los envía.
    await pg.exec('DELETE FROM appointments');
    const outcomeAppt = async (status: string, days: number) => {
      const a = await service.create(admin, { ...input, scheduledAt: inDays(days) });
      return status === 'scheduled' ? a : service.changeStatus(admin, a.id, { status });
    };
    const noBuy = await outcomeAppt('no_purchase', 2);
    assert.equal(noBuy.status, 'no_purchase');
    assert.equal(noBuy.reminders.day_before.reason, 'no compró');
    const noReply = await outcomeAppt('no_response', 3);
    assert.equal(noReply.reminders.same_day.reason, 'no respondió');
    await outcomeAppt('purchased', 4);
    await outcomeAppt('purchased', 5);
    await outcomeAppt('cancelled', 6);
    await outcomeAppt('scheduled', 7);
    const fixed = await service.changeStatus(admin, noReply.id, { status: 'purchased' });
    assert.equal(fixed.status, 'purchased', 'corrige el resultado sin volver a agendar');
    // Legado: una cita "Realizada" antigua sigue listándose y se puede reclasificar.
    const legacy = await outcomeAppt('scheduled', 8);
    await query(`UPDATE appointments SET status = 'done' WHERE id = $1`, [legacy.id]);
    // Un vendedor independiente no suma en el resumen de Macsomenos.
    await service.changeStatus(seller, (await service.create(seller, { ...input, scheduledAt: inDays(2) })).id, { status: 'purchased' });
    for (const a of (await query(`SELECT id FROM appointments WHERE status <> 'scheduled'`)) as any[]) {
      await query(`UPDATE appointments SET reminders = jsonb_set(jsonb_set(reminders, '{same_day,state}', '"pending"'), '{same_day,dueAt}', to_jsonb((now() - interval '1 second')::text)) WHERE id = $1`, [a.id]);
    }
    const beforeOutcomes = calls.length;
    await reminders.drain();
    assert.equal(calls.length, beforeOutcomes, 'las citas con resultado (o legadas) no avisan');

    let sum = await service.summary(admin);
    assert.equal(sum.withOutcome, 4);
    assert.deepEqual(sum.outcomes.purchased, { count: 3, percent: 75 });
    assert.deepEqual(sum.outcomes.no_purchase, { count: 1, percent: 25 });
    assert.deepEqual(sum.outcomes.no_response, { count: 0, percent: 0 });
    assert.equal(sum.legacyDone, 1);
    assert.equal(sum.cancelled, 1);
    assert.equal(sum.scheduled, 1);
    const sellerSum = await service.summary(seller);
    assert.equal(sellerSum.withOutcome, 1);
    assert.equal(sellerSum.conversionRate, 100);
    // Por rango de fecha de la cita.
    sum = await service.summary(admin, { from: inDays(3, '00:00'), to: inDays(5, '23:59') });
    assert.equal(sum.withOutcome, 3);
    assert.equal(sum.conversionRate, 100);
    await assert.rejects(() => service.summary(admin, { from: 'ayer' }), /ISO/);

    // Filtros: cada resultado, el legado y 'closed' (todos los resultados).
    assert.equal((await service.list(admin, { status: 'purchased' })).items.length, 3);
    assert.equal((await service.list(admin, { status: 'no_purchase' })).items.length, 1);
    assert.equal((await service.list(admin, { status: 'no_response' })).items.length, 0);
    assert.equal((await service.list(admin, { status: 'done' })).items.length, 1);
    assert.equal((await service.list(admin, { status: 'closed' })).items.length, 5);
    await assert.rejects(() => service.list(admin, { status: 'realizada' }), /Estado no válido/);
    const reclassified = await service.changeStatus(admin, legacy.id, { status: 'no_purchase' });
    assert.equal(reclassified.status, 'no_purchase');
    assert.equal((await service.summary(admin)).legacyDone, 0);

    // Deshacer un resultado de una cita ya pasada: vuelve a agendada (vencida) sin avisos y se puede reprogramar.
    const past = await service.create(admin, { ...input, scheduledAt: inDays(2) });
    await query(`UPDATE appointments SET scheduled_at = now() - interval '2 days' WHERE id = $1`, [past.id]);
    await service.changeStatus(admin, past.id, { status: 'purchased' });
    const undone = await service.changeStatus(admin, past.id, { status: 'scheduled' });
    assert.equal(undone.status, 'scheduled');
    assert.equal(undone.reminders.day_before.state, 'skipped');
    assert.equal(undone.reminders.same_day.reason, 'la cita ya pasó');
    const beforePast = calls.length;
    await reminders.drain();
    assert.equal(calls.length, beforePast, 'una cita vencida no avisa');
    assert.equal((await service.update(admin, past.id, { scheduledAt: inDays(3) })).reminders.day_before.state, 'pending');
    // Igual para un vendedor independiente (sus avisos siempre están omitidos).
    const sellerPast = await service.create(seller, { ...input, scheduledAt: inDays(2) });
    await query(`UPDATE appointments SET scheduled_at = now() - interval '1 day' WHERE id = $1`, [sellerPast.id]);
    await service.changeStatus(seller, sellerPast.id, { status: 'no_response' });
    assert.equal((await service.changeStatus(seller, sellerPast.id, { status: 'scheduled' })).status, 'scheduled');
    await pg.query('DELETE FROM appointments WHERE id = ANY($1::uuid[])', [[past.id, sellerPast.id]]);

    // "Próximas semanas": cita sin fecha, sin avisos, listada al final de las próximas.
    await assert.rejects(() => service.create(admin, { ...input, scheduledAt: undefined }), /ISO/, 'la fecha sigue siendo obligatoria salvo null explícito');
    await assert.rejects(() => service.create(admin, { ...input, scheduledAt: '' }), /ISO/);
    const undated = await service.create(admin, { ...input, scheduledAt: null });
    assert.equal(undated.scheduled_at, null);
    assert.deepEqual(undated.reminders, {});
    let upcoming = (await service.list(admin, {})).items;
    assert.equal(upcoming[upcoming.length - 1].id, undated.id, 'sin fecha al final');
    assert.ok(!(await service.list(admin, { status: 'scheduled', from: inDays(-1, '00:00') })).items.some((i: any) => i.id === undated.id), 'un rango explícito excluye las sin fecha');
    // Al fijar la fecha se programan los avisos; volver a "por definir" los omite.
    const dated = await service.update(admin, undated.id, { scheduledAt: inDays(4) });
    assert.ok(dated.scheduled_at);
    assert.equal(dated.reminders.day_before.state, 'pending');
    const undatedAgain = await service.update(admin, undated.id, { scheduledAt: null });
    assert.equal(undatedAgain.scheduled_at, null);
    assert.deepEqual(undatedAgain.reminders, {});
    assert.equal((await service.update(admin, undated.id, { scheduledAt: null, note: 'llamar en 2 semanas' })).note, 'llamar en 2 semanas');
    // Resultado y vuelta a agendar sin fecha no fallan por "pasado".
    await service.changeStatus(admin, undated.id, { status: 'no_response' });
    const rescheduled = await service.changeStatus(admin, undated.id, { status: 'scheduled' });
    assert.equal(rescheduled.status, 'scheduled');
    assert.deepEqual(rescheduled.reminders, {});
    await service.changeStatus(admin, undated.id, { status: 'cancelled' });
    await assert.rejects(() => service.update(admin, undated.id, { scheduledAt: inDays(3) }), /agendada/);
    const beforeUndated = calls.length;
    await reminders.drain();
    assert.equal(calls.length, beforeUndated);
    upcoming = (await service.list(admin, { status: 'all' })).items;
    assert.equal(upcoming[upcoming.length - 1].id, undated.id, 'NULLS LAST también en orden descendente');
    console.log('appointments.test.ts ok');
  } finally {
    globalThis.fetch = originalFetch;
    reminders.onModuleDestroy();
    for (const key of keys) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
    await pg.close();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
