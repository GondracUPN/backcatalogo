import { MigrationInterface, QueryRunner } from 'typeorm';

// Aditiva: ventas de accesorios sueltos con cantidad y confirmación de Servicios
// (accesorios entregados con el equipo y su desglose de ingreso/costo/ganancia).
// sold_records puede no existir aún (se crea al primer uso): IF EXISTS lo tolera.
export class SoldRecordsQuantity1792454800000 implements MigrationInterface {
  name = 'SoldRecordsQuantity1792454800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS sold_records ADD COLUMN IF NOT EXISTS quantity integer NOT NULL DEFAULT 1`);
    await queryRunner.query(`ALTER TABLE IF EXISTS sold_records ADD COLUMN IF NOT EXISTS accesorios_desglose jsonb NULL`);
    await queryRunner.query(`ALTER TABLE IF EXISTS sold_records ADD COLUMN IF NOT EXISTS accesorios_confirmados_at timestamptz NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS sold_records DROP COLUMN IF EXISTS accesorios_confirmados_at`);
    await queryRunner.query(`ALTER TABLE IF EXISTS sold_records DROP COLUMN IF EXISTS accesorios_desglose`);
    await queryRunner.query(`ALTER TABLE IF EXISTS sold_records DROP COLUMN IF EXISTS quantity`);
  }
}
