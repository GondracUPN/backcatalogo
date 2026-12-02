import { MigrationInterface, QueryRunner } from 'typeorm';

// Aditiva: costo de cada venta de un vendedor externo (copiado del precio de costo de su unidad)
// para calcular su ganancia. sold_records puede no existir aún (se crea al primer uso).
export class SellerCostAmount1792455200000 implements MigrationInterface {
  name = 'SellerCostAmount1792455200000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS sold_records ADD COLUMN IF NOT EXISTS cost_amount numeric(14,2) NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`ALTER TABLE IF EXISTS sold_records DROP COLUMN IF EXISTS cost_amount`);
  }
}
