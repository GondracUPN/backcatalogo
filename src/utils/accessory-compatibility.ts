// Compatibilidad de accesorios con modelos Apple.
// - notes.servicesModelosCompatibles: lista enviada por Servicios en cada snapshot.
// - notes.modelosCompatibles: edición manual en el catálogo (tiene prioridad, aunque esté vacía).
export const MAX_COMPATIBLE_MODELS = 200;
export const MAX_COMPATIBLE_MODEL_LENGTH = 120;

/** Recorta, descarta vacíos/largos/no texto, quita duplicados (sin distinguir mayúsculas) y limita a 200. */
export function sanitizeCompatibleModels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const label = item.trim();
    if (!label || label.length > MAX_COMPATIBLE_MODEL_LENGTH) continue;
    const key = label.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(label);
    if (result.length >= MAX_COMPATIBLE_MODELS) break;
  }
  return result;
}

/** Lista efectiva: manual si existe como array (incluso vacía); si no, la de Servicios; si no, []. */
export function effectiveCompatibleModels(notes: any): string[] {
  if (Array.isArray(notes?.modelosCompatibles)) return sanitizeCompatibleModels(notes.modelosCompatibles);
  if (Array.isArray(notes?.servicesModelosCompatibles)) return sanitizeCompatibleModels(notes.servicesModelosCompatibles);
  return [];
}

/** Claves de notas que solo escribe el snapshot de Servicios (nunca el navegador) en accesorios sincronizados. */
const SNAPSHOT_KEYS = ['accessoryLotIds', 'costoCompraUnitario', 'accessorySourceTitle', 'accessoryCode'];

/** Quita de unas notas entrantes (creación) ambas listas de compatibilidad; la manual solo entra por `modelosCompatibles`. */
export function withoutCompatibilityNotes(notes: any): any {
  if (!notes || typeof notes !== 'object') return notes;
  const copy = { ...notes };
  delete copy.modelosCompatibles;
  delete copy.servicesModelosCompatibles;
  return copy;
}

/**
 * Las notas que envía el navegador pueden estar desfasadas (un snapshot de Servicios llegó entre tanto).
 * Se toman SIEMPRE de las notas guardadas: la lista de Servicios y, en accesorios sincronizados (sku acc-*),
 * lotes, costo unitario, título de origen y código. La lista manual también, salvo que se esté editando
 * en esta misma petición (`manualFromIncoming`), en cuyo caso se respeta lo que ya calculó accessoryFields.
 */
export function carryCompatibilityNotes(incoming: any, stored: any, options: { sku?: unknown; manualFromIncoming?: boolean } = {}): any {
  const result = { ...(incoming && typeof incoming === 'object' ? incoming : {}) };
  const keys = ['servicesModelosCompatibles'];
  if (!options.manualFromIncoming) keys.push('modelosCompatibles');
  if (/^acc-/i.test(String(options.sku || ''))) keys.push(...SNAPSHOT_KEYS);
  for (const key of keys) {
    delete result[key];
    if (stored?.[key] !== undefined) result[key] = stored[key];
  }
  return result;
}
