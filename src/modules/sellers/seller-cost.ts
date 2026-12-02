import { BadRequestException } from '@nestjs/common';

/**
 * Precio de costo que registra un vendedor externo para calcular su ganancia.
 * Se guarda en las notas de su unidad con las mismas claves que usa Servicios:
 * equipos → valor.costoTotal; accesorios → costoCompraUnitario (por unidad).
 */
const MAX_COST = 1_000_000_000;

function asObject(notes: unknown): Record<string, any> {
  if (!notes) return {};
  if (typeof notes === 'string') {
    try {
      const parsed = JSON.parse(notes);
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }
  return typeof notes === 'object' && !Array.isArray(notes) ? (notes as Record<string, any>) : {};
}

const validCost = (value: unknown) => {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
};

/** Costo por unidad guardado en las notas (null si no se registró). */
export function sellerUnitCost(notes: unknown, accessory: boolean): number | null {
  const n = asObject(notes);
  if (accessory) return validCost(n.costoCompraUnitario);
  return validCost(n.valor?.costoTotal);
}

/** «» o null quitan el costo; si no, un importe en soles entre 0 y mil millones (2 decimales). */
export function parsePurchaseCost(raw: unknown): number | null {
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) return null;
  const n = typeof raw === 'number' ? raw : Number(String(raw).trim().replace(',', '.'));
  if (!Number.isFinite(n) || n < 0 || n > MAX_COST) throw new BadRequestException('Precio de costo inválido');
  return Math.round(n * 100) / 100;
}

/** Devuelve las notas con el costo puesto (o quitado si cost es null), sin tocar lo demás. */
export function withSellerCost(notes: unknown, cost: number | null, accessory: boolean): Record<string, any> {
  const next: Record<string, any> = { ...asObject(notes) };
  if (accessory) {
    if (cost === null) delete next.costoCompraUnitario;
    else next.costoCompraUnitario = cost;
    return next;
  }
  const valor = { ...(next.valor && typeof next.valor === 'object' ? next.valor : {}) };
  if (cost === null) delete valor.costoTotal;
  else valor.costoTotal = cost;
  if (Object.keys(valor).length) next.valor = valor;
  else delete next.valor;
  return next;
}

/** Costo de una venta (costo por unidad × cantidad), solo para unidades de un vendedor externo. */
export function saleCostAmount(unit: { owner_user_id?: unknown; notes?: unknown; category?: unknown } | null | undefined, quantity: number): number | null {
  if (!unit || unit.owner_user_id === null || unit.owner_user_id === undefined) return null;
  const cost = sellerUnitCost(unit.notes, String(unit.category || '').toLowerCase() === 'accesorios');
  if (cost === null) return null;
  return Math.round(cost * Math.max(1, Number(quantity) || 1) * 100) / 100;
}
