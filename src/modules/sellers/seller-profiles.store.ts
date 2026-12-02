import { runOnce } from '../../utils/run-once';

export type SqlRunner = { query: (sql: string, params?: unknown[]) => Promise<any> };

/**
 * Perfil de vendedor externo (no afiliado a Macsomenos): su WhatsApp para los productos
 * que publica, su plantilla de mensaje y su código de SKU. También enlaza las cuentas
 * que un vendedor externo crea para su equipo (parent_user_id).
 * Tabla aparte de "User": así el login no depende de que esta migración ya se haya aplicado.
 */
export const SELLER_PROFILES_DDL = [
  `CREATE TABLE IF NOT EXISTS seller_profiles (
    user_id integer PRIMARY KEY,
    parent_user_id integer NULL,
    whatsapp_phone text NULL,
    whatsapp_message text NULL,
    sku_prefix text NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
  `CREATE UNIQUE INDEX IF NOT EXISTS uq_seller_profiles_sku_prefix ON seller_profiles (UPPER(sku_prefix)) WHERE sku_prefix IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_seller_profiles_parent ON seller_profiles (parent_user_id)`,
  // Punto donde el vendedor externo entrega gratis (opcional; vacío = sin recojo gratis en sus productos).
  `ALTER TABLE seller_profiles ADD COLUMN IF NOT EXISTS pickup_point text NULL`,
];

export function ensureSellerProfilesTable(db: SqlRunner) {
  return runOnce('seller_profiles:table', async () => {
    for (const sql of SELLER_PROFILES_DDL) await db.query(sql);
  });
}

function rowsOf(result: any): any[] {
  return (Array.isArray(result?.[0]) ? result[0] : result) || [];
}

export type SellerProfile = {
  user_id: number;
  parent_user_id: number | null;
  whatsapp_phone: string | null;
  whatsapp_message: string | null;
  sku_prefix: string | null;
  pickup_point: string | null;
};

export async function getSellerProfile(db: SqlRunner, userId: number): Promise<SellerProfile | null> {
  await ensureSellerProfilesTable(db);
  const row = rowsOf(await db.query(`SELECT user_id, parent_user_id, whatsapp_phone, whatsapp_message, sku_prefix, pickup_point FROM seller_profiles WHERE user_id = $1`, [userId]))[0];
  return row ? { ...row, user_id: Number(row.user_id), parent_user_id: row.parent_user_id === null ? null : Number(row.parent_user_id) } : null;
}

/** Igual que getSellerProfile pero nunca falla (p. ej. en el login, si la tabla no se pudo crear). */
export async function safeSellerProfile(db: SqlRunner, userId: number): Promise<SellerProfile | null> {
  try {
    return await getSellerProfile(db, userId);
  } catch (error) {
    console.warn('[sellers] perfil no disponible:', error instanceof Error ? error.message : error);
    return null;
  }
}

export type PublicSellerContact = { whatsapp: string; message: string | null; pickup: string | null };

/**
 * Datos públicos por dueño: WhatsApp y plantilla (solo si configuró número) y punto de recojo gratis.
 * Todo dueño externo recibe una entrada, aunque no tenga perfil: así la ficha sabe que no es de Macsomenos.
 * Tolera fallos: nunca rompe el catálogo.
 */
export async function publicSellerContacts(db: SqlRunner, ownerIds: Array<number | null | undefined>) {
  const map = new Map<number, PublicSellerContact>();
  const ids = Array.from(new Set(ownerIds.filter((id): id is number => id !== null && id !== undefined && Number.isInteger(Number(id))).map(Number)));
  if (!ids.length) return map;
  for (const id of ids) map.set(id, { whatsapp: '', message: null, pickup: null });
  try {
    await ensureSellerProfilesTable(db);
    const rows = rowsOf(await db.query(`SELECT user_id, whatsapp_phone, whatsapp_message, pickup_point FROM seller_profiles WHERE user_id = ANY($1::int[])`, [ids]));
    for (const row of rows) {
      const whatsapp = row.whatsapp_phone ? String(row.whatsapp_phone) : '';
      map.set(Number(row.user_id), {
        whatsapp,
        // La plantilla solo se usa con el número del vendedor; sin número, la consulta va a Macsomenos con su mensaje.
        message: whatsapp && row.whatsapp_message ? String(row.whatsapp_message) : null,
        pickup: row.pickup_point ? String(row.pickup_point) : null,
      });
    }
  } catch (error) {
    console.warn('[sellers] contactos no disponibles:', error instanceof Error ? error.message : error);
  }
  return map;
}

// Prefijos que el sistema ya interpreta (Macsomenos, preventa, Servicios, accesorios, recuperados).
export const RESERVED_SKU_PREFIXES = ['MS', 'PREV', 'SVC', 'ACC', 'REC'];

/** Código de SKU del vendedor: 2 a 6 letras/números, empieza por letra, en mayúsculas. */
export function normalizeSkuPrefix(value: unknown): string | null {
  const raw = String(value ?? '').trim().toUpperCase();
  if (!raw) return null;
  if (!/^[A-Z][A-Z0-9]{1,5}$/.test(raw)) throw new Error('El código de SKU debe tener de 2 a 6 letras o números y empezar por una letra.');
  const reserved = RESERVED_SKU_PREFIXES.find((prefix) => raw.startsWith(prefix));
  if (reserved) throw new Error(`Los códigos que empiezan por ${reserved} están reservados por la tienda; elige otro.`);
  return raw;
}

/** Número de WhatsApp: solo dígitos (con código de país; 9 dígitos se asumen de Perú). */
export function normalizeWhatsappPhone(value: unknown): string | null {
  const digits = String(value ?? '').replace(/\D/g, '');
  if (!digits) return null;
  const full = digits.length === 9 ? `51${digits}` : digits;
  if (full.length < 8 || full.length > 15) throw new Error('El número de WhatsApp debe tener entre 8 y 15 dígitos (incluye el código de país).');
  return full;
}

/** Número del SKU que pone el vendedor: solo dígitos y letras, sin el código. */
export function normalizeSkuNumber(value: unknown, prefix: string): string | null {
  let raw = String(value ?? '').trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) return null;
  if (raw.startsWith(`${prefix}-`)) raw = raw.slice(prefix.length + 1);
  else if (raw.startsWith(prefix)) raw = raw.slice(prefix.length);
  raw = raw.replace(/^[-_]+/, '');
  if (!/^[A-Z0-9][A-Z0-9-]{0,19}$/.test(raw)) throw new Error('El número de SKU solo puede tener letras, números y guiones (máx. 20).');
  return raw;
}

/** Siguiente número libre para el código del vendedor (PREFIJO-1, PREFIJO-2…). */
export async function nextSellerSkuNumber(db: SqlRunner, prefix: string, offset = 0): Promise<string> {
  const rows = rowsOf(await db.query(
    // Se calcula en la BD con numeric (precisión exacta, sin límite de cifras): un SKU manual
    // enorme no desborda ni bloquea la numeración. El resultado vuelve como texto.
    `SELECT (COALESCE(MAX((regexp_match(sku, '^' || $1 || '-(\\d{1,20})$'))[1]::numeric), 0) + 1 + $2::int)::text AS next FROM (
       SELECT sku FROM staged_products WHERE UPPER(sku) LIKE $1 || '-%'
       UNION ALL SELECT sku FROM products WHERE UPPER(sku) LIKE $1 || '-%'
     ) skus`,
    [prefix, Math.max(0, Math.trunc(offset))],
  ));
  return String(rows[0]?.next || 1 + offset);
}
