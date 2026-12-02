import { BadRequestException, Body, ConflictException, Controller, ForbiddenException, Get, Headers, Param, Post } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import * as bcrypt from 'bcryptjs';
import { Repository } from 'typeorm';
import { User } from '../../entities/user.entity';
import { requireRole, sellerKind, StaffPayload } from '../../utils/staff-auth';
import { AuthService } from '../auth/auth.service';
import { ensureSellerProfilesTable, getSellerProfile, normalizeSkuPrefix, normalizeWhatsappPhone } from './seller-profiles.store';

function rowsOf(result: any): any[] {
  return (Array.isArray(result?.[0]) ? result[0] : result) || [];
}

const MESSAGE_MAX = 500;
const PICKUP_MAX = 200;

/**
 * Configuración propia del vendedor externo (no afiliado a Macsomenos): su WhatsApp y mensaje para
 * los productos que publica, su código de SKU y las cuentas de su equipo.
 */
@Controller('admin/seller')
export class SellersController {
  constructor(private auth: AuthService, @InjectRepository(User) private usersRepo: Repository<User>) {}

  private requireExternal(authHeader?: string): StaffPayload {
    const staff = requireRole(this.auth, authHeader, ['VENDEDOR']);
    if (sellerKind(staff) !== 'external') throw new ForbiddenException('Solo el vendedor externo dueño de la cuenta puede hacer esto.');
    return staff;
  }

  /** Código de SKU del dueño del inventario (el vendedor externo o, para su equipo, el de su vendedor). */
  @Get('sku-prefix')
  async skuPrefix(@Headers('authorization') authHeader: string) {
    const staff = requireRole(this.auth, authHeader, ['VENDEDOR']);
    const kind = sellerKind(staff);
    if (kind !== 'external' && kind !== 'team') return { skuPrefix: '' };
    const ownerId = kind === 'team' ? Number(staff.parentUserId) : Number(staff.sub);
    const profile = await getSellerProfile(this.usersRepo.manager, ownerId);
    return { skuPrefix: profile?.sku_prefix || '' };
  }

  @Get('profile')
  async profile(@Headers('authorization') authHeader: string) {
    const staff = this.requireExternal(authHeader);
    const profile = await getSellerProfile(this.usersRepo.manager, staff.sub);
    return {
      username: staff.username,
      whatsappPhone: profile?.whatsapp_phone || '',
      whatsappMessage: profile?.whatsapp_message || '',
      skuPrefix: profile?.sku_prefix || '',
      pickupPoint: profile?.pickup_point || '',
    };
  }

  @Post('profile')
  async saveProfile(@Headers('authorization') authHeader: string, @Body() body: any) {
    const staff = this.requireExternal(authHeader);
    let phone: string | null;
    let prefix: string | null;
    try {
      phone = normalizeWhatsappPhone(body?.whatsappPhone);
      prefix = normalizeSkuPrefix(body?.skuPrefix);
    } catch (error) {
      throw new BadRequestException(error instanceof Error ? error.message : 'Datos no válidos');
    }
    const message = String(body?.whatsappMessage ?? '').trim();
    if (message.length > MESSAGE_MAX) throw new BadRequestException(`El mensaje no puede superar ${MESSAGE_MAX} caracteres.`);
    // Vacío = sus productos no ofrecen recojo gratis.
    const pickup = String(body?.pickupPoint ?? '').replace(/\s+/g, ' ').trim();
    if (pickup.length > PICKUP_MAX) throw new BadRequestException(`El punto de recojo no puede superar ${PICKUP_MAX} caracteres.`);
    await ensureSellerProfilesTable(this.usersRepo.manager);
    try {
      await this.usersRepo.manager.query(
        `INSERT INTO seller_profiles (user_id, whatsapp_phone, whatsapp_message, sku_prefix, pickup_point) VALUES ($1,$2,$3,$4,$5)
         ON CONFLICT (user_id) DO UPDATE SET whatsapp_phone = EXCLUDED.whatsapp_phone, whatsapp_message = EXCLUDED.whatsapp_message,
           sku_prefix = EXCLUDED.sku_prefix, pickup_point = EXCLUDED.pickup_point, updated_at = now()`,
        [staff.sub, phone, message || null, prefix, pickup || null],
      );
    } catch (error: any) {
      if (String(error?.code) === '23505') throw new ConflictException('Ese código de SKU ya lo usa otro vendedor; elige otro.');
      throw error;
    }
    return this.profile(authHeader);
  }

  /** Cuentas del equipo: vendedores creados por este vendedor externo, que trabajan sobre su inventario. */
  @Get('team')
  async team(@Headers('authorization') authHeader: string) {
    const staff = this.requireExternal(authHeader);
    await ensureSellerProfilesTable(this.usersRepo.manager);
    const rows = rowsOf(await this.usersRepo.manager.query(
      `SELECT u.id, u.username, u."createdAt" AS created_at FROM seller_profiles p JOIN "User" u ON u.id = p.user_id
       WHERE p.parent_user_id = $1 ORDER BY u.id`,
      [staff.sub],
    ));
    return { items: rows.map((row) => ({ id: Number(row.id), username: row.username, createdAt: row.created_at })) };
  }

  @Post('team')
  async createTeamMember(@Headers('authorization') authHeader: string, @Body() body: any) {
    const staff = this.requireExternal(authHeader);
    const username = String(body?.username || '').trim();
    const password = String(body?.password || '');
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) throw new BadRequestException('El usuario debe tener de 3 a 40 letras, números, puntos, guiones o guiones bajos.');
    if (password.length < 10) throw new BadRequestException('La contraseña debe tener al menos 10 caracteres.');
    if (await this.usersRepo.findOne({ where: { username } })) throw new ConflictException('Ese usuario ya existe.');
    await ensureSellerProfilesTable(this.usersRepo.manager);
    const passwordHash = await bcrypt.hash(password, 10);
    // Siempre vendedor, sin acceso al inventario de Macsomenos y enlazado a este vendedor.
    const created = await this.usersRepo.manager.transaction(async (mgr) => {
      // Se bloquea al vendedor y se comprueba que sigue siendo externo (el admin pudo cambiarlo a la vez).
      const parent = rowsOf(await mgr.query(`SELECT role, can_view_service_inventory FROM "User" WHERE id = $1 FOR UPDATE`, [staff.sub]))[0];
      if (!parent || String(parent.role).toUpperCase() !== 'VENDEDOR' || parent.can_view_service_inventory) {
        throw new ForbiddenException('Solo el vendedor externo dueño de la cuenta puede hacer esto.');
      }
      const user = await mgr.getRepository(User).save(mgr.getRepository(User).create({ username, passwordHash, role: 'VENDEDOR', canViewServiceInventory: false }));
      await mgr.query(`INSERT INTO seller_profiles (user_id, parent_user_id) VALUES ($1, $2)`, [user.id, staff.sub]);
      return user;
    });
    return { id: created.id, username: created.username };
  }

  @Post('team/:id/delete')
  async deleteTeamMember(@Headers('authorization') authHeader: string, @Param('id') idRaw: string) {
    const staff = this.requireExternal(authHeader);
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('Usuario no válido.');
    const profile = await getSellerProfile(this.usersRepo.manager, id);
    if (!profile || profile.parent_user_id !== Number(staff.sub)) throw new BadRequestException('Ese usuario no es de tu equipo.');
    // Solo cuentas que siguen siendo vendedores de su equipo (el admin pudo cambiarle el rol o la afiliación).
    const member = await this.usersRepo.findOne({ where: { id } });
    if (!member || String(member.role).toUpperCase() !== 'VENDEDOR' || member.canViewServiceInventory) {
      throw new BadRequestException('Ese usuario no es de tu equipo.');
    }
    await this.usersRepo.manager.transaction(async (mgr) => {
      await mgr.query(`DELETE FROM seller_profiles WHERE user_id = $1`, [id]);
      await mgr.getRepository(User).delete({ id });
    });
    return { ok: true };
  }
}
