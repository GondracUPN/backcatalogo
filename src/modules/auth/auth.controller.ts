import { Body, Controller, Delete, Get, Headers, HttpCode, HttpStatus, Param, Post, Put, Req, UnauthorizedException, ForbiddenException, BadRequestException, ConflictException, ServiceUnavailableException } from '@nestjs/common';
import { AuthService } from './auth.service';
import { LoginDto, RegisterDto } from '../../dtos/auth.dto';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { User } from '../../entities/user.entity';
import * as bcrypt from 'bcryptjs';
import { loginClientIp } from '../../utils/login-attempts';
import { ensureSellerProfilesTable, getSellerProfile } from '../sellers/seller-profiles.store';
import { sellerKind } from '../../utils/staff-auth';

@Controller('auth')
export class AuthController {
  constructor(private auth: AuthService, @InjectRepository(User) private usersRepo: Repository<User>) {}

  @Post('login')
  @HttpCode(HttpStatus.OK)
  async login(@Body() body: LoginDto, @Req() req?: Parameters<typeof loginClientIp>[0]) {
    const { username, password } = body || {};
    const user = await this.auth.validateUser(username, password, loginClientIp(req));
    // Cuenta del equipo de un vendedor externo: su sesión trabaja sobre el inventario de ese vendedor.
    // Si el perfil no se puede leer no se entra: una cuenta del equipo recibiría permisos de vendedor externo.
    let profile: Awaited<ReturnType<typeof getSellerProfile>> = null;
    if (String(user.role).toUpperCase() === 'VENDEDOR' && !user.canViewServiceInventory) {
      try {
        profile = await getSellerProfile(this.usersRepo.manager, user.id);
      } catch (error) {
        console.warn('[auth] perfil de vendedor no disponible:', error instanceof Error ? error.message : error);
        throw new ServiceUnavailableException('No se pudo iniciar sesión; inténtalo de nuevo en unos minutos.');
      }
    }
    const parentUserId = profile?.parent_user_id ?? null;
    const token = this.auth.signToken({ sub: user.id, username: user.username, role: user.role, canViewServiceInventory: user.canViewServiceInventory, parentUserId });
    // Frontend espera roles en minúsculas ("admin", "vendedor", "cliente")
    const roleLc = String(user.role || '').toLowerCase();
    return { access_token: token, user: { id: user.id, username: user.username, role: roleLc, canViewServiceInventory: user.canViewServiceInventory, parentUserId, sellerKind: sellerKind({ role: user.role, canViewServiceInventory: user.canViewServiceInventory, parentUserId }) } };
  }

  @Get('me')
  async me(@Headers('authorization') authHeader?: string) {
    const token = (authHeader || '').startsWith('Bearer ')
      ? (authHeader || '').substring(7)
      : undefined;
    if (!token) throw new UnauthorizedException();
    try {
      const payload = this.auth.verifyToken(token);
      return { ...payload, role: String(payload.role || '').toLowerCase(), sellerKind: sellerKind(payload) } as any;
    } catch {
      throw new UnauthorizedException();
    }
  }

  @Get('users')
  async listUsers(@Headers('authorization') authHeader?: string) {
    const payload = this.requireRole(authHeader, ['ADMIN']);
    if (!payload) throw new ForbiddenException();
    const users = await this.usersRepo.find({ select: { id: true, username: true, role: true, canViewServiceInventory: true } as any });
    // Opcional: normalizar rol a minúsculas para UI
    return users.map(u => ({ ...u, role: String(u.role).toLowerCase() }));
  }

  @Post('register')
  async register(@Headers('authorization') authHeader: string, @Body() body: RegisterDto) {
    const payload = this.requireRole(authHeader, ['ADMIN']);
    if (!payload) throw new ForbiddenException();
    const { username, password } = body || {};
    const roleUp = String((body as any)?.role || 'CLIENTE').trim().toUpperCase();
    if (!username || !String(username).trim()) throw new BadRequestException('username required');
    if (!password || String(password).length < 10) throw new BadRequestException('password must be at least 10 characters');
    if (!['ADMIN', 'VENDEDOR', 'CLIENTE'].includes(roleUp)) throw new BadRequestException('invalid role');
    const exists = await this.usersRepo.findOne({ where: { username } });
    if (exists) throw new ConflictException('username already exists');
    const passwordHash = await bcrypt.hash(password, 10);
    const canViewServiceInventory = roleUp === 'VENDEDOR' && Boolean((body as any)?.canViewServiceInventory);
    const user = await this.usersRepo.save(this.usersRepo.create({ username, passwordHash, role: roleUp as any, canViewServiceInventory }));
    return { id: user.id, username: user.username, role: String(user.role).toLowerCase(), canViewServiceInventory: user.canViewServiceInventory };
  }

  @Put('users/:id')
  async updateUser(@Headers('authorization') authHeader: string, @Param('id') idRaw: string, @Body() body: any) {
    const payload = this.requireRole(authHeader, ['ADMIN']);
    if (!payload) throw new ForbiddenException();
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('invalid user id');
    const user = await this.usersRepo.findOne({ where: { id } });
    if (!user) throw new BadRequestException('user not found');

    const username = String(body?.username ?? user.username).trim();
    const role = String(body?.role ?? user.role).trim().toUpperCase();
    const password = String(body?.password || '');
    if (username.length < 3) throw new BadRequestException('username must be at least 3 characters');
    if (!['ADMIN', 'VENDEDOR', 'CLIENTE'].includes(role)) throw new BadRequestException('invalid role');
    if (password && password.length < 10) throw new BadRequestException('password must be at least 10 characters');
    const duplicate = await this.usersRepo.findOne({ where: { username } });
    if (duplicate && duplicate.id !== id) throw new ConflictException('username already exists');
    if (Number(payload.sub) === id && role !== 'ADMIN') throw new BadRequestException('you cannot remove your own admin role');

    const canViewServiceInventory = role === 'VENDEDOR' && Boolean(body?.canViewServiceInventory);
    const stillExternal = role === 'VENDEDOR' && !canViewServiceInventory;
    await ensureSellerProfilesTable(this.usersRepo.manager);

    user.username = username;
    user.role = role as any;
    user.canViewServiceInventory = canViewServiceInventory;
    if (password) user.passwordHash = await bcrypt.hash(password, 10);
    const saved = await this.usersRepo.manager.transaction(async (mgr) => {
      // Fila bloqueada: una cuenta de equipo creada a la vez espera a este cambio y lo ve.
      await mgr.query(`SELECT id FROM "User" WHERE id = $1 FOR UPDATE`, [id]);
      if (!stillExternal) {
        // Un vendedor externo con equipo no puede dejar de serlo: su equipo quedaría sin dueño.
        const team = await mgr.query(`SELECT 1 FROM seller_profiles WHERE parent_user_id = $1 LIMIT 1`, [id]);
        if (Array.isArray(team) && team.length) throw new BadRequestException('Este vendedor tiene cuentas en su equipo; elimínalas antes de cambiar su rol o afiliación.');
      }
      const result = await mgr.getRepository(User).save(user);
      // Si deja de ser vendedor externo, deja también de pertenecer al equipo de otro vendedor.
      if (!stillExternal) await mgr.query(`UPDATE seller_profiles SET parent_user_id = NULL, updated_at = now() WHERE user_id = $1 AND parent_user_id IS NOT NULL`, [id]);
      return result;
    });
    return { id: saved.id, username: saved.username, role: String(saved.role).toLowerCase(), canViewServiceInventory: saved.canViewServiceInventory };
  }

  @Delete('users/:id')
  async deleteUser(@Headers('authorization') authHeader: string, @Param('id') idRaw: string) {
    const payload = this.requireRole(authHeader, ['ADMIN']);
    if (!payload) throw new ForbiddenException();
    const id = Number(idRaw);
    if (!Number.isInteger(id) || id <= 0) throw new BadRequestException('invalid user id');
    if (Number(payload.sub) === id) throw new BadRequestException('you cannot delete your own user');
    const user = await this.usersRepo.findOne({ where: { id } });
    if (!user) throw new BadRequestException('user not found');
    // Un vendedor externo con equipo: primero se eliminan las cuentas de su equipo (si no, quedarían sin dueño).
    await ensureSellerProfilesTable(this.usersRepo.manager);
    await this.usersRepo.manager.transaction(async (mgr) => {
      await mgr.query(`SELECT id FROM "User" WHERE id = $1 FOR UPDATE`, [id]);
      const team = await mgr.query(`SELECT 1 FROM seller_profiles WHERE parent_user_id = $1 LIMIT 1`, [id]);
      if (Array.isArray(team) && team.length) throw new BadRequestException('Este vendedor tiene cuentas en su equipo; elimínalas antes.');
      await mgr.query(`DELETE FROM seller_profiles WHERE user_id = $1`, [id]);
      await mgr.getRepository(User).delete({ id });
    });
    return { ok: true };
  }

  private requireRole(authHeader: string | undefined, roles: string[]) {
    const token = (authHeader || '').startsWith('Bearer ')
      ? (authHeader || '').substring(7)
      : undefined;
    if (!token) return null;
    try {
      const payload = this.auth.verifyToken(token);
      if (!roles.includes(String(payload.role || '').toUpperCase())) return null;
      return payload;
    } catch {
      return null;
    }
  }
}
