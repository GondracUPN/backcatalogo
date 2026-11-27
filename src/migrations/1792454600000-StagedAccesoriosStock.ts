import { MigrationInterface, QueryRunner } from 'typeorm';

// Aditiva: accesorios de stock que Servicios reservó para la unidad y la
// revisión aplicada. NULL en la revisión = Servicios aún no informó nada.
export class StagedAccesoriosStock1792454600000 implements MigrationInterface {
  name = 'StagedAccesoriosStock1792454600000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE staged_products ADD COLUMN IF NOT EXISTS accesorios_stock jsonb NOT NULL DEFAULT '[]'::jsonb`);
    await queryRunner.query(`ALTER TABLE staged_products ADD COLUMN IF NOT EXISTS accesorios_stock_revision integer NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE staged_products DROP COLUMN IF EXISTS accesorios_stock_revision`);
    await queryRunner.query(`ALTER TABLE staged_products DROP COLUMN IF EXISTS accesorios_stock`);
  }
}
