import { BadRequestException } from '@nestjs/common';
import { ownerUserIdForStaff, sellerKind, StaffPayload } from './staff-auth';
import { ensureSellerProfilesTable } from '../modules/sellers/seller-profiles.store';

/**
 * owner: tienda cuyos datos se ven (null = Macsomenos); all: todas las tiendas (solo admin).
 * costs: si quien consulta puede ver costos y ganancia de ese alcance (solo los de su propia tienda).
 */
export type SalesScope = { owner: number | null; all: boolean; costs?: boolean };

type Db = { query: (sql: string, params?: unknown[]) => Promise<any> };

/**
 * Tienda a la que pertenece la cuenta para ver costos: admin → Macsomenos (null);
 * vendedor externo y su equipo (vinculado a él) → su tienda; afiliados y otros → ninguna (undefined).
 */
export function storeOfStaff(staff: Parameters<typeof sellerKind>[0] & { sub?: unknown }): number | null | undefined {
  const kind = sellerKind(staff);
  if (kind === 'admin') return null;
  if (kind === 'external' || kind === 'team') return ownerUserIdForStaff(staff as any);
  return undefined;
}

/** Cada tienda ve solo sus propios costos y ganancias; nadie ve los de otra tienda (ni el admin). */
export function canSeeCostsOf(staff: Parameters<typeof storeOfStaff>[0], ownerUserId: unknown): boolean {
  const store = storeOfStaff(staff);
  if (store === undefined) return false;
  const owner = ownerUserId === null || ownerUserId === undefined ? null : Number(ownerUserId);
  return store === owner;
}

export function scopeForStaff(
  staff: StaffPayload,
  requestedOwner?: string,
): SalesScope {
  if (String(staff.role).toUpperCase() !== 'ADMIN') {
    const owner = ownerUserIdForStaff(staff);
    return { owner, all: false, costs: canSeeCostsOf(staff, owner) };
  }
  if (requestedOwner === 'all') return { owner: null, all: true, costs: false };
  if (!requestedOwner || requestedOwner === 'macsomenos')
    return { owner: null, all: false, costs: true };
  if (
    !/^[1-9]\d*$/.test(requestedOwner) ||
    !Number.isSafeInteger(Number(requestedOwner))
  ) {
    throw new BadRequestException('Vendedor inválido');
  }
  return { owner: Number(requestedOwner), all: false, costs: false };
}

/**
 * El admin solo consulta tiendas: vendedores externos dueños de su inventario. No las cuentas
 * afiliadas a Macsomenos ni las cuentas de equipo (ayudantes), que ya cuentan dentro de su tienda.
 */
export async function assertStoreOwner(db: Db, owner: number | null) {
  if (owner === null) return;
  await ensureSellerProfilesTable(db);
  const rows = await db.query(
    `SELECT 1 FROM "User" u
      WHERE u.id = $1 AND upper(u.role::text) = 'VENDEDOR' AND NOT COALESCE(u.can_view_service_inventory, false)
        AND NOT EXISTS (SELECT 1 FROM seller_profiles sp WHERE sp.user_id = u.id AND sp.parent_user_id IS NOT NULL)`,
    [owner],
  );
  if (!(Array.isArray(rows) ? rows : (rows as any)?.rows || []).length) throw new BadRequestException('Tienda no válida');
}
