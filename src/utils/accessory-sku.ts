// Código comercial de los accesorios (ACC-16). El sku guardado (acc-lot-509) es el identificador de
// sincronización: sigue siendo la clave de stock, ventas y vínculos, pero no se muestra ni se busca por él.
import { parseRowNotes } from './public-catalog';

type Query = (sql: string, params?: unknown[]) => Promise<any>;

const SYNCED = /^acc-(?:ref|lot)-/i;

/** Mismo criterio que `accessorySku` del frontend. Sin código conocido, un accesorio sincronizado conserva su sku. */
export function commercialSku(row: { sku?: unknown; category?: unknown; notes?: unknown } | null | undefined): string {
  const sku = String(row?.sku ?? '').trim();
  const synced = SYNCED.test(sku);
  if (!synced && String(row?.category ?? '').trim().toLowerCase() !== 'accesorios') return sku;
  const code = String(parseRowNotes(row)?.accessoryCode ?? '').trim().replace(/^ACC[-_\s]*/i, '');
  if (code) return `ACC-${code}`;
  return synced || !sku ? sku : `ACC-${sku.replace(/^(?:PREV-)?(?:ACC|MS|SVC)[-_\s]*/i, '')}`;
}

/** Código numérico guardado en las notas (texto) de `alias`. No convierte a JSON: hay notas antiguas inválidas. */
export function accessoryCodeSql(alias: string) {
  return `substring(${alias}.notes::text from '"accessoryCode": *"?([0-9]+)')`;
}

/** Equivalente SQL de `commercialSku` para una fila de staged_products. */
export function commercialSkuSql(alias: string) {
  return `(CASE WHEN ${alias}.sku ~* '^acc-(ref|lot)-' THEN COALESCE('ACC-' || ${accessoryCodeSql(alias)}, ${alias}.sku)
    WHEN lower(${alias}.category) = 'accesorios' THEN 'ACC-' || COALESCE(${accessoryCodeSql(alias)}, regexp_replace(${alias}.sku, '^(PREV-)?(ACC|MS|SVC)[-_ ]*', '', 'i'))
    ELSE ${alias}.sku END)`;
}

/** Número de «ACC-16», «acc 16», «acc16» o «SKU ACC-16»; null si no es un código de accesorio. */
export function accessoryCodeFrom(value: unknown): string | null {
  return String(value ?? '').trim().match(/^(?:SKU[\s:#]*)?ACC[-_\s:#]*(\d+)$/i)?.[1] ?? null;
}

/** Registros que copiaron el sku interno (citas, solicitudes): lo devuelve como código comercial. */
export async function withCommercialSkus<T extends { sku?: string | null }>(query: Query, rows: T[]): Promise<T[]> {
  const skus = [...new Set(rows.map((row) => String(row.sku || '')).filter((sku) => SYNCED.test(sku)))];
  if (!skus.length) return rows;
  const found = await query(`SELECT sku, category, notes FROM staged_products WHERE sku = ANY($1::text[])`, [skus]);
  const codes = new Map<string, string>(found.map((row: any) => [row.sku, commercialSku(row)]));
  return rows.map((row) => ({ ...row, sku: codes.get(String(row.sku || '')) ?? row.sku }));
}
