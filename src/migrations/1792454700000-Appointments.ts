import { MigrationInterface, QueryRunner } from 'typeorm';
import { APPOINTMENTS_DDL } from '../modules/appointments/appointments.schema';

// Aditiva: agenda de citas con clientes y estado de sus recordatorios por WhatsApp.
export class Appointments1792454700000 implements MigrationInterface {
  name = 'Appointments1792454700000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const sql of APPOINTMENTS_DDL) await queryRunner.query(sql);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    await queryRunner.query(`DROP TABLE IF EXISTS appointments`);
  }
}
