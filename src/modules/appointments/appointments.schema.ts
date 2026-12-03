import { DataSource } from 'typeorm';
import { runOnce } from '../../utils/run-once';

export const APPOINTMENTS_DDL = [
  `CREATE TABLE IF NOT EXISTS appointments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    customer_name text NULL,
    customer_contact text NOT NULL,
    product_id uuid NULL,
    product_title text NOT NULL,
    sku text NULL,
    scheduled_at timestamptz NOT NULL,
    note text NULL,
    status text NOT NULL DEFAULT 'scheduled',
    owner_user_id integer NULL,
    created_by integer NULL,
    source_request_id uuid NULL,
    reminders jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  // Tipo de cita: 'almacen' (el cliente viene) o 'entrega' (vamos al lugar indicado).
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS appointment_type text NOT NULL DEFAULT 'almacen'`,
  `ALTER TABLE appointments ADD COLUMN IF NOT EXISTS delivery_location text NULL`,
  // Citas "Próximas semanas": sin fecha hasta que el cliente la indique (scheduled_at NULL).
  `ALTER TABLE appointments ALTER COLUMN scheduled_at DROP NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_appointments_status_scheduled ON appointments (status, scheduled_at)`,
  `CREATE INDEX IF NOT EXISTS idx_appointments_owner ON appointments (owner_user_id, scheduled_at)`,
];

export function ensureAppointmentsTable(db: DataSource) {
  return runOnce('appointments:table', async () => {
    for (const sql of APPOINTMENTS_DDL) await db.query(sql);
  });
}
