import { BadRequestException, Body, Controller, ForbiddenException, Get, Headers, HttpCode, Post, Query, Req } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { AuthService } from '../auth/auth.service';
import { ownerUserIdForStaff, requireRole, sellerKind } from '../../utils/staff-auth';
import { limitRequest, visitorIp } from '../../utils/rate-limit';
import { AnalyticsService, parseRange } from './analytics.service';
import { cleanEvent } from './event-ingest';
import { sellerTraffic } from './seller-traffic';
import { assertStoreOwner } from '../../utils/sales-scope';

const MAX_EVENTS = 25;

@Controller()
export class AnalyticsController {
  constructor(private analytics: AnalyticsService, private auth: AuthService, private db: DataSource) {}

  /**
   * Público: recibe eventos de navegación en lote. Sin consentimiento analítico
   * los identificadores se descartan y el evento solo suma a los totales.
   */
  @Post('site/events')
  @HttpCode(204)
  async ingest(@Body() body: any, @Req() req?: any) {
    // La web envía como mucho un lote cada 2,5 s; el margen cubre varias personas tras la misma IP.
    limitRequest('events', visitorIp(req), 120, 60_000, 'Demasiados eventos');
    const raw = Array.isArray(body?.events) ? body.events : [];
    if (raw.length > MAX_EVENTS) throw new BadRequestException(`Máximo ${MAX_EVENTS} eventos por envío`);
    const context = {
      consent: body?.consent === true,
      sessionId: body?.sessionId,
      visitorId: body?.visitorId,
      ownHost: String(process.env.SITE_HOST || 'macsomenos.com').toLowerCase(),
    };
    const events = raw.map((event: any) => cleanEvent(event, context)).filter(Boolean);
    await this.analytics.insert(events as any);
  }

  @Get('admin/analytics/overview')
  overview(@Headers('authorization') authHeader: string, @Query('from') from?: string, @Query('to') to?: string, @Query('group') group?: string) {
    requireRole(this.auth, authHeader, ['ADMIN']);
    return this.analytics.overview(parseRange(from, to, group));
  }

  @Get('admin/analytics/products')
  products(@Headers('authorization') authHeader: string, @Query('from') from?: string, @Query('to') to?: string) {
    requireRole(this.auth, authHeader, ['ADMIN']);
    return this.analytics.products(parseRange(from, to, 'month'));
  }

  @Get('admin/analytics/searches')
  searches(@Headers('authorization') authHeader: string, @Query('from') from?: string, @Query('to') to?: string) {
    requireRole(this.auth, authHeader, ['ADMIN']);
    return this.analytics.searches(parseRange(from, to, 'month'));
  }

  @Get('admin/analytics/funnel')
  funnel(@Headers('authorization') authHeader: string, @Query('from') from?: string, @Query('to') to?: string) {
    requireRole(this.auth, authHeader, ['ADMIN']);
    return this.analytics.funnel(parseRange(from, to, 'month'));
  }

  /**
   * Visitas a los productos de una tienda (vendedor externo). La tienda (el vendedor o su equipo,
   * vinculado a él) solo ve los suyos: el dueño sale del token, nunca de la consulta. Los afiliados no
   * tienen acceso. El admin indica ?owner= y solo puede pedir tiendas reales. Periodo máximo: 1 año.
   */
  @Get('admin/analytics/seller/traffic')
  sellerTraffic(@Headers('authorization') authHeader: string, @Query('from') from?: string, @Query('to') to?: string, @Query('owner') ownerRaw?: string): Promise<any> {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    let owner: number | null;
    if (sellerKind(staff) === 'admin') {
      if (!/^[1-9]\d{0,9}$/.test(String(ownerRaw || ''))) throw new BadRequestException('Vendedor inválido');
      owner = Number(ownerRaw);
    } else {
      const kind = sellerKind(staff);
      if (kind !== 'external' && kind !== 'team') throw new ForbiddenException('El análisis de visitas es para las tiendas');
      owner = ownerUserIdForStaff(staff);
    }
    if (owner === null) throw new ForbiddenException();
    const range = parseRange(from, to, 'day');
    if (range.to.getTime() - range.from.getTime() > 366 * 864e5) throw new BadRequestException('El periodo máximo para las visitas es de un año');
    const store = owner;
    // Solo el admin elige la tienda; una cuenta de tienda trae su dueño en el token.
    if (sellerKind(staff) !== 'admin') return sellerTraffic(this.db, range, store);
    return assertStoreOwner(this.db, store).then(() => sellerTraffic(this.db, range, store));
  }

  @Get('admin/analytics/sources')
  sources(@Headers('authorization') authHeader: string, @Query('from') from?: string, @Query('to') to?: string) {
    requireRole(this.auth, authHeader, ['ADMIN']);
    return this.analytics.sources(parseRange(from, to, 'month'));
  }
}
