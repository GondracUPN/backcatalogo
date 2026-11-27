import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { StagedAccesoriosStock1792454600000 } from '../migrations/1792454600000-StagedAccesoriosStock';

async function main() {
  const pg = new PGlite();
  const query = async (sql: string, params: any[] = []) => (await pg.query(sql, params)).rows as any[];
  await pg.exec(`CREATE TABLE staged_products(id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku text);
    CREATE TABLE sold_records(id uuid DEFAULT gen_random_uuid() PRIMARY KEY, product_id uuid, sku text, sale_price numeric(12,2) NOT NULL DEFAULT 0, sold_at timestamptz NOT NULL DEFAULT now());`);
  await query(`INSERT INTO staged_products(sku) VALUES ('MS-123')`);
  const migration = new StagedAccesoriosStock1792454600000();
  await migration.up({ query } as any);
  await migration.up({ query } as any); // idempotente, como el arranque
  assert.deepEqual((await query('SELECT accesorios_stock, accesorios_stock_revision FROM staged_products'))[0], { accesorios_stock: [], accesorios_stock_revision: null });
  await query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS accesorios_stock_ids jsonb NULL`);
  await query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS accesorios_stock_revision integer NULL`);
  const insert = (ids: number[] | null, rev: number | null) => query(
    `INSERT INTO sold_records (product_id, sku, sale_price, accesorios_stock_ids, accesorios_stock_revision) VALUES (gen_random_uuid(), 'MS-123', 4200, $1::jsonb, $2) RETURNING *`,
    [ids === null ? null : JSON.stringify(ids), rev],
  );
  assert.deepEqual((await insert([815], 4))[0].accesorios_stock_ids, [815]);
  assert.deepEqual((await insert([], 4))[0].accesorios_stock_ids, []);
  const legacy = (await insert(null, null))[0];
  assert.equal(legacy.accesorios_stock_ids, null);
  assert.equal(legacy.accesorios_stock_revision, null);
  await migration.down({ query } as any);
  console.log('accesorios-stock SQL: OK');
}

main().catch((error) => { console.error(error); process.exit(1); });
