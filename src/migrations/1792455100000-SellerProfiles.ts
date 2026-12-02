import { MigrationInterface, QueryRunner } from 'typeorm';
import { SELLER_PROFILES_DDL } from '../modules/sellers/seller-profiles.store';
import { DELETE_REQUESTS_DDL } from '../modules/sellers/delete-requests.store';

// Aditiva: perfil de vendedor externo (WhatsApp, mensaje, código de SKU, equipo) y
// solicitudes de eliminación/despublicación que aprueba el admin o el vendedor dueño.
export class SellerProfiles1792455100000 implements MigrationInterface {
  name = 'SellerProfiles1792455100000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of [...SELLER_PROFILES_DDL, ...DELETE_REQUESTS_DDL]) await queryRunner.query(sql);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS product_delete_requests`);
    await queryRunner.query(`DROP TABLE IF EXISTS seller_profiles`);
  }
}
