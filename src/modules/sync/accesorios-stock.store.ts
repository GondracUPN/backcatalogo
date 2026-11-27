import { BadRequestException } from '@nestjs/common';
import type { EntityManager } from 'typeorm';
import { StagedProduct } from '../../entities/staged-product.entity';

export type AccesorioStock = { productoId: number; nombre: string; costoCompraUnitario?: number | null };
export const MAX_ACCESORIOS_STOCK = 30;

/** Costo opcional: número finito >= 0 con 2 decimales, o null. Cualquier otra cosa es inválida. */
function parseCosto(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 9999999999.99) {
    throw new BadRequestException('Invalid accesoriosStock');
  }
  return Math.round(value * 100) / 100;
}

/**
 * Valida los accesorios de stock que Servicios reservó para una unidad.
 * Devuelve null si el evento no trae los campos; lanza 400 si vienen mal formados.
 */
export function parseAccesoriosStock(p: any): { items: AccesorioStock[]; revision: number } | null {
  if (p?.accesoriosStock === undefined && p?.accesoriosStockRevision === undefined) return null;
  const raw = p?.accesoriosStock;
  const revision = p?.accesoriosStockRevision;
  if (!Array.isArray(raw) || raw.length > MAX_ACCESORIOS_STOCK || !Number.isSafeInteger(revision) || revision < 0) {
    throw new BadRequestException('Invalid accesoriosStock');
  }
  const items: AccesorioStock[] = raw.map((item: any) => ({
    productoId: item?.productoId,
    nombre: typeof item?.nombre === 'string' ? item.nombre.trim().slice(0, 120) : '',
    // Sin la propiedad no se inventa un costo: solo se guarda lo que Servicios envió.
    ...(item?.costoCompraUnitario === undefined ? {} : { costoCompraUnitario: parseCosto(item.costoCompraUnitario) }),
  }));
  if (items.some((item) => !Number.isSafeInteger(item.productoId) || item.productoId < 1 || item.productoId > 2147483647 || !item.nombre)
    || new Set(items.map((item) => item.productoId)).size !== items.length) {
    throw new BadRequestException('Invalid accesoriosStock');
  }
  return { items, revision };
}

/**
 * Aplica los accesorios de stock a las filas del SKU sin tocar sus datos
 * comerciales. La revisión de Servicios es la idempotencia real: una revisión
 * igual se confirma sin cambios y una más antigua se ignora.
 */
export async function applyAccesoriosStock(
  manager: Pick<EntityManager, 'transaction'>,
  sku: string,
  data: { items: AccesorioStock[]; revision: number },
  sourceIds: string[] = [],
) {
  return manager.transaction(async (em) => {
    // Un lock por SKU y por source_id (una ficha con SKU editado sigue siendo la misma unidad), en orden determinista.
    const lockIds = Array.from(new Set(sourceIds.filter(Boolean)));
    const lockKeys = Array.from(new Set(['accesorios-stock:' + sku, ...lockIds.map((id) => 'accesorios-stock-src:' + id)])).sort();
    for (const key of lockKeys) await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [key]);
    const staged = em.getRepository(StagedProduct);
    // También por source_id: una ficha cuyo SKU se editó sigue siendo la misma unidad de Servicios.
    const rows = await staged.find({ where: [{ sku }, ...lockIds.map((source_id) => ({ source_id }))] });
    if (!rows.length) return 'not_found' as const;
    const pending = rows.filter((row) => row.accesorios_stock_revision == null || row.accesorios_stock_revision < data.revision);
    let applied = 0;
    for (const row of pending) {
      // Condicional en SQL: una revisión más nueva escrita entre la lectura y el UPDATE nunca se pisa.
      const result = await em.query(
        `UPDATE staged_products SET accesorios_stock = $2::jsonb, accesorios_stock_revision = $3
         WHERE id = $1 AND (accesorios_stock_revision IS NULL OR accesorios_stock_revision < $3) RETURNING id`,
        [row.id, JSON.stringify(data.items), data.revision],
      );
      const updated = Array.isArray(result?.[0]) ? result[0] : result;
      if (Array.isArray(updated) && updated.length) applied += 1;
    }
    if (applied) return 'applied' as const;
    return rows.some((row) => row.accesorios_stock_revision === data.revision) ? 'current' as const : 'stale' as const;
  });
}

/** Pide al frontend que revalide el catálogo. Nunca falla ni bloquea la operación. */
export async function revalidateCatalogTags() {
  if (process.env.MACSO_TEST_DATABASE_URL) return;
  try {
    await fetch(`${process.env.NEXT_BASE_URL || 'http://127.0.0.1:3000'}/api/admin/revalidate`, {
      method: 'POST', signal: AbortSignal.timeout(5000),
      headers: { 'Content-Type': 'application/json', ...(process.env.REVALIDATE_SECRET ? { 'x-revalidate-secret': process.env.REVALIDATE_SECRET } : {}) },
      body: JSON.stringify({ tags: ['catalog-products', 'catalog-staged'] }),
    });
  } catch {}
}
