import { ForbiddenException, UnauthorizedException } from '@nestjs/common';
import { AuthService } from '../modules/auth/auth.service';

export type StaffPayload = ReturnType<AuthService['verifyToken']>;

/** Valida el JWT del encabezado Authorization y exige uno de los roles indicados. */
export function requireRole(auth: AuthService, authHeader: string | undefined, roles: string[]): StaffPayload {
  const token = (authHeader || '').startsWith('Bearer ') ? (authHeader || '').substring(7) : '';
  if (!token) throw new UnauthorizedException();
  let payload: StaffPayload;
  try {
    payload = auth.verifyToken(token);
  } catch {
    throw new UnauthorizedException();
  }
  if (!roles.includes(String(payload.role || '').toUpperCase())) throw new ForbiddenException();
  return payload;
}

/**
 * null = inventario/datos de Macsomenos; número = datos de un vendedor externo.
 * Una cuenta del equipo de un vendedor externo trabaja sobre los datos de ese vendedor.
 */
export function ownerUserIdForStaff(staff: Pick<StaffPayload, 'role' | 'sub' | 'canViewServiceInventory'> & { parentUserId?: number | null }): number | null {
  if (String(staff?.role || '').toUpperCase() !== 'VENDEDOR' || staff?.canViewServiceInventory) return null;
  return staff.parentUserId ? Number(staff.parentUserId) : Number(staff.sub);
}

export type SellerKind = 'admin' | 'affiliated' | 'external' | 'team' | 'other';

/** admin; afiliado (ve el inventario de Macsomenos); externo (dueño de su inventario); team (cuenta del equipo de un externo). */
export function sellerKind(staff: { role?: string; canViewServiceInventory?: boolean; parentUserId?: number | null } | null | undefined): SellerKind {
  const role = String(staff?.role || '').toUpperCase();
  if (role === 'ADMIN') return 'admin';
  if (role !== 'VENDEDOR') return 'other';
  if (staff?.canViewServiceInventory) return 'affiliated';
  return staff?.parentUserId ? 'team' : 'external';
}

/** Quién puede borrar/despublicar sin pedir aprobación: el admin y el vendedor externo dueño. */
export function canDeleteDirectly(staff: Parameters<typeof sellerKind>[0]) {
  const kind = sellerKind(staff);
  return kind === 'admin' || kind === 'external';
}
