import { MigrationInterface, QueryRunner } from 'typeorm';
import { RESERVATIONS_DDL } from '../modules/reservations/reservations.store';

// Aditiva: reservas de equipos del inventario (adelanto del cliente y fecha límite de pago).
export class UnitReservations1792455000000 implements MigrationInterface {
  name = 'UnitReservations1792455000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of RESERVATIONS_DDL) await queryRunner.query(sql);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS unit_reservations`);
  }
}
