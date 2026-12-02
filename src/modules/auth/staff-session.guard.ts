import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthService } from './auth.service';
import { ensureSellerProfilesTable, SqlRunner } from '../sellers/seller-profiles.store';

type SessionClaims = { sub: number; role: string; canViewServiceInventory: boolean; parentUserId: number | null };

/**
 * El JWT dura 7 días: si la cuenta se eliminó o cambió su rol, afiliación o vendedor dueño,
 * la sesión antigua ya no vale. Devuelve false si el token no coincide con la base de datos.
 */
export async function sessionStillValid(db: SqlRunner, claims: SessionClaims): Promise<boolean> {
  if (!Number.isInteger(Number(claims.sub))) return false;
  const rowsOf = (result: any) => ((Array.isArray(result?.[0]) ? result[0] : result) || []);
  const row = rowsOf(await db.query(`SELECT role, can_view_service_inventory FROM "User" WHERE id = $1`, [claims.sub]))[0];
  if (!row) return false;
  const role = String(row.role || '').toUpperCase();
  if (role !== String(claims.role || '').toUpperCase()) return false;
  if (role !== 'VENDEDOR') return true;
  if (Boolean(row.can_view_service_inventory) !== Boolean(claims.canViewServiceInventory)) return false;
  if (claims.canViewServiceInventory) return true;
  // Solo los vendedores no afiliados dependen de seller_profiles (equipo de un vendedor externo).
  await ensureSellerProfilesTable(db);
  const profile = rowsOf(await db.query(`SELECT parent_user_id FROM seller_profiles WHERE user_id = $1`, [claims.sub]))[0];
  const parent = profile?.parent_user_id === null || profile?.parent_user_id === undefined ? null : Number(profile.parent_user_id);
  return parent === (claims.parentUserId ?? null);
}

/** Guard global: toda petición con un token de personal válido se contrasta con la cuenta actual. */
@Injectable()
export class StaffSessionGuard implements CanActivate {
  constructor(private auth: AuthService, private db: DataSource) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    if (context.getType() !== 'http') return true;
    const req = context.switchToHttp().getRequest();
    const header = String(req?.headers?.authorization || '');
    if (!header.startsWith('Bearer ')) return true;
    let claims: SessionClaims;
    try {
      claims = this.auth.verifyToken(header.substring(7));
    } catch {
      return true; // token inválido o caducado: lo rechaza cada endpoint como hasta ahora
    }
    if (!(await sessionStillValid(this.db, claims))) {
      throw new UnauthorizedException('Tu sesión ya no es válida; vuelve a iniciar sesión.');
    }
    return true;
  }
}
