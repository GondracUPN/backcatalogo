import { MigrationInterface, QueryRunner } from 'typeorm';

// Aditiva: citas "Próximas semanas" sin fecha (scheduled_at NULL hasta que el cliente la indique).
// Los resultados de cita (purchased / no_purchase / no_response) no requieren DDL: status es text.
// Las citas antiguas en 'done' NO se migran: se conservan como "Realizada (sin resultado)" para no
// inflar la conversión con compras que nadie registró; el panel permite reclasificarlas.
// appointments puede no existir aún (se crea al primer uso): IF EXISTS lo tolera.
export class AppointmentOutcomes1792455400000 implements MigrationInterface {
  name = 'AppointmentOutcomes1792455400000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS appointments ALTER COLUMN scheduled_at DROP NOT NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Para restaurar NOT NULL, las citas sin fecha se cancelan con su última fecha de modificación.
    await queryRunner.query(`DO $$ BEGIN
      IF to_regclass('public.appointments') IS NOT NULL THEN
        UPDATE appointments SET scheduled_at = updated_at, status = 'cancelled' WHERE scheduled_at IS NULL;
        ALTER TABLE appointments ALTER COLUMN scheduled_at SET NOT NULL;
      END IF;
    END $$`);
  }
}
