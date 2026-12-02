import { MigrationInterface, QueryRunner } from 'typeorm';

// Aditiva: tipo de cita (almacén o entrega) y lugar de entrega.
// appointments puede no existir aún (se crea al primer uso): IF EXISTS lo tolera.
export class AppointmentType1792454900000 implements MigrationInterface {
  name = 'AppointmentType1792454900000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS appointment_type text NOT NULL DEFAULT 'almacen'`);
    await queryRunner.query(`ALTER TABLE IF EXISTS appointments ADD COLUMN IF NOT EXISTS delivery_location text NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS appointments DROP COLUMN IF EXISTS delivery_location`);
    await queryRunner.query(`ALTER TABLE IF EXISTS appointments DROP COLUMN IF EXISTS appointment_type`);
  }
}
