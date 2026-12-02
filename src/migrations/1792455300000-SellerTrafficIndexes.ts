import { MigrationInterface, QueryRunner } from 'typeorm';

// Índices parciales para atribuir la procedencia de las visitas de cada tienda (análisis de vendedores):
// entradas por sesión y entradas anónimas por página. Solo afectan a las filas page_view con procedencia.
export class SellerTrafficIndexes1792455300000 implements MigrationInterface {
  name = 'SellerTrafficIndexes1792455300000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_analytics_landing_session ON analytics_events (session_id, occurred_at) WHERE event_type = 'page_view' AND source IS NOT NULL AND session_id IS NOT NULL`);
    await queryRunner.query(`CREATE INDEX IF NOT EXISTS idx_analytics_landing_anon_path ON analytics_events (path, occurred_at) WHERE event_type = 'page_view' AND source IS NOT NULL AND session_id IS NULL`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP INDEX IF EXISTS idx_analytics_landing_anon_path`);
    await queryRunner.query(`DROP INDEX IF EXISTS idx_analytics_landing_session`);
  }
}
