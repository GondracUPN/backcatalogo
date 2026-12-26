import { mallForPlace } from '../modules/delivery/delivery-cost';
import { exactPointMatch, locationKey, type PointLike } from '../modules/delivery/location-matching';

/** Lugares fijos del selector «Lugar de venta», con su escritura correcta. */
export const FIXED_SALE_LOCATIONS = ['Delivery', 'Shalom'] as const;
/** Un lugar aparece como opción propia cuando supera este número de ventas. */
export const FREQUENT_SALE_PLACE_MIN = 10;

const FIXED_BY_KEY = new Map<string, string>(FIXED_SALE_LOCATIONS.map((name) => [locationKey(name), name]));

/** Recorta el texto y corrige «delivery»/«SHALOM»/«CC Jockey Plaza» a su nombre oficial. */
export function normalizeSaleLocation(value: unknown): string {
  const text = String(value ?? '').trim().replace(/\s+/g, ' ');
  return FIXED_BY_KEY.get(locationKey(text)) || mallForPlace(text)?.name || text;
}

export type SaleDestination = { name: string; kind: 'mall' | 'shalom' | 'other' | 'unknown'; sales: number; revenue: number; delivery: number };

/** Ventas entregadas fuera del almacén, agrupadas por destino. «Delivery» a secas no dice a dónde se llevó. */
export function saleDestinations(rows: Array<{ text: unknown; sales: unknown; revenue: unknown; delivery: unknown }>): SaleDestination[] {
  const groups = new Map<string, SaleDestination & { top: number }>();
  for (const row of rows) {
    const text = normalizeSaleLocation(row.text);
    const kind = !text || text === 'Delivery' ? 'unknown' : text === 'Shalom' ? 'shalom' : mallForPlace(text) ? 'mall' : 'other';
    const key = kind === 'unknown' ? '' : locationKey(text) || text;
    const sales = Number(row.sales) || 0;
    const group = groups.get(key) || { name: kind === 'unknown' ? 'Delivery sin destino anotado' : text, kind, sales: 0, revenue: 0, delivery: 0, top: sales };
    // Mismo lugar escrito de varias formas: se muestra la más usada.
    if (kind === 'other' && sales > group.top) Object.assign(group, { name: text, top: sales });
    group.sales += sales;
    group.revenue += Number(row.revenue) || 0;
    group.delivery += Number(row.delivery) || 0;
    groups.set(key, group);
  }
  return Array.from(groups.values())
    .map(({ top: _top, ...group }) => group)
    .sort((a, b) => b.sales - a.sales || b.revenue - a.revenue || a.name.localeCompare(b.name, 'es'));
}

/**
 * Agrupa los lugares escritos a mano (sin distinguir mayúsculas, tildes ni el
 * prefijo «CC») y devuelve los que tienen más de FREQUENT_SALE_PLACE_MIN ventas.
 * Si coinciden con un punto de entrega registrado se usa su nombre oficial.
 * Con skipFixed (por defecto) se omiten Delivery/Shalom, que ya son opciones fijas; un vendedor
 * externo no tiene opciones fijas, así que para él cuentan como cualquier otro lugar.
 */
export function frequentSalePlaces(rows: Array<{ text: unknown; n: unknown }>, points: PointLike[] = [], skipFixed = true) {
  const groups = new Map<string, { names: Map<string, number>; count: number; point: PointLike | null }>();
  for (const row of rows) {
    const text = String(row.text ?? '').trim().replace(/\s+/g, ' ');
    const point = exactPointMatch(text, points);
    const key = point ? `point:${point.id}` : locationKey(text);
    if (!key || (skipFixed && FIXED_BY_KEY.has(locationKey(text)))) continue;
    const n = Number(row.n) || 0;
    const group = groups.get(key) || { names: new Map<string, number>(), count: 0, point };
    group.count += n;
    group.names.set(text, (group.names.get(text) || 0) + n);
    groups.set(key, group);
  }
  return Array.from(groups.values())
    .filter((group) => group.count > FREQUENT_SALE_PLACE_MIN)
    .map((group) => ({
      name: group.point?.name || Array.from(group.names.entries()).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0][0],
      count: group.count,
    }))
    .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name, 'es'));
}
