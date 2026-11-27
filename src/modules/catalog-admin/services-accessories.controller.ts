import { BadRequestException, Body, Controller, Get, Headers, NotFoundException, Param, Put, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import { StagedProduct } from '../../entities/staged-product.entity';
import { AuthService } from '../auth/auth.service';
import { applyAccesoriosStock, parseAccesoriosStock, revalidateCatalogTags } from '../sync/accesorios-stock.store';
import { requireRole, ownerUserIdForStaff } from '../../utils/staff-auth';
import { ServicesAccessoriesClient } from './services-accessories.client';

const LINKABLE_STATUS = new Set(['draft', 'listed', 'published']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Accesorios de stock de un equipo de Servicios, editables desde el panel.
 * El costo de compra solo lo ve el administrador (igual que en el inventario).
 */
@Controller('admin/staged')
export class ServicesAccessoriesController {
  constructor(
    private auth: AuthService,
    @InjectRepository(StagedProduct) private stagedRepo: Repository<StagedProduct>,
    private client: ServicesAccessoriesClient,
  ) {}

  private async linkedUnit(authHeader: string | undefined, id: string) {
    const staff = requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    if (!UUID.test(String(id || ''))) throw new NotFoundException('not found');
    const staged = await this.stagedRepo.findOne({ where: { id } });
    if (!staged) throw new NotFoundException('not found');
    const actual = staged.owner_user_id === null || staged.owner_user_id === undefined ? null : Number(staged.owner_user_id);
    if (actual !== ownerUserIdForStaff(staff)) throw new UnauthorizedException();
    const sku = String(staged.sku || '').trim();
    // Solo equipos de Servicios (MS-<n>): ni accesorios sueltos ni fichas propias de un vendedor.
    if (!/^MS-\d+$/i.test(sku) || String(staged.category || '').toLowerCase() === 'accesorios' || actual !== null
      || !LINKABLE_STATUS.has(String(staged.status || '').toLowerCase())) {
      throw new BadRequestException('Este equipo no está vinculado a Servicios');
    }
    return { staff, staged, sku: sku.toUpperCase() };
  }

  private visible<T extends { costoCompraUnitario: number | null }>(staff: any, items: T[]): T[] {
    return String(staff?.role || '').toUpperCase() === 'ADMIN' ? items : items.map((item) => ({ ...item, costoCompraUnitario: null }));
  }

  @Get(':id/services-accessories')
  async get(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const { staff, sku } = await this.linkedUnit(authHeader, id);
    const card = await this.client.get(sku);
    return { ...card, accesorios: this.visible(staff, card.accesorios), disponibles: this.visible(staff, card.disponibles) };
  }

  @Put(':id/services-accessories')
  async put(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const { staff, staged, sku } = await this.linkedUnit(authHeader, id);
    const ids = body?.productoIds;
    if (!Number.isSafeInteger(body?.revision) || body.revision < 0 || !Array.isArray(ids) || ids.length > 30
      || ids.some((value: unknown) => !Number.isSafeInteger(value) || (value as number) < 1 || (value as number) > 2147483647)
      || new Set(ids).size !== ids.length) {
      throw new BadRequestException('Selección de accesorios inválida');
    }
    // Selección vigente en Servicios: con ella se sabe qué lotes se reservan o liberan.
    const before = await this.client.get(sku);
    // Un 409 de Servicios sale tal cual y no toca nada local.
    const result = await this.client.put(sku, body.revision, ids);
    const data = parseAccesoriosStock({ accesoriosStock: result.accesorios, accesoriosStockRevision: result.revision });
    if (data) {
      // Servicios avisa por evento 30 s después: se aplica ya la revisión devuelta para que el panel no vea datos viejos.
      const applied = await applyAccesoriosStock(this.stagedRepo.manager, sku, data, [staged.source_id]);
      if (applied === 'applied') await revalidateCatalogTags();
    }
    if (before.revision === body.revision) {
      // Servicios ya descontó (+/-1) los lotes: el inventario del catálogo lo refleja sin esperar al snapshot,
      // que luego fija el valor exacto. Si la revisión no coincide, solo se espera al snapshot.
      const prev = new Set(before.accesorios.map((item) => item.productoId));
      const next = new Set(result.accesorios.map((item) => item.productoId));
      const deltas = new Map<number, number>();
      for (const lot of next) if (!prev.has(lot)) deltas.set(lot, -1);
      for (const lot of prev) if (!next.has(lot)) deltas.set(lot, 1);
      if (deltas.size && await adjustAccessoryLots(this.stagedRepo.manager, deltas)) await revalidateCatalogTags();
    }
    return { ok: true, revision: result.revision, accesorios: this.visible(staff, result.accesorios) };
  }
}

/**
 * Ajusta el stock de las filas de accesorio del catálogo que contienen esos lotes de Servicios
 * (sku acc-lot-<id> o notes.accessoryLotIds). Devuelve si cambió alguna.
 */
export async function adjustAccessoryLots(manager: EntityManager, deltas: Map<number, number>) {
  return manager.transaction(async (em) => {
    const rows: Array<{ id: string; sku: string; notes: string | null }> = await em.query(
      `SELECT id, sku, notes FROM staged_products WHERE sku LIKE 'acc-%' ORDER BY sku FOR UPDATE`,
    );
    let changed = false;
    for (const row of rows) {
      let lots: number[] = [];
      try { lots = (JSON.parse(String(row.notes || '{}'))?.accessoryLotIds || []).map(Number); } catch { lots = []; }
      const own = /^acc-lot-(\d+)$/.exec(String(row.sku));
      if (own) lots.push(Number(own[1]));
      const delta = [...new Set(lots)].reduce((sum, lot) => sum + (deltas.get(lot) || 0), 0);
      if (!delta) continue;
      await em.query(`UPDATE staged_products SET stock = GREATEST(0, COALESCE(stock, 0) + $2), updated_at = now() WHERE id = $1`, [row.id, delta]);
      await em.query(`UPDATE products SET stock = GREATEST(0, COALESCE(stock, 0) + $2) WHERE sku = $1`, [row.sku, delta]);
      changed = true;
    }
    return changed;
  });
}

/** Catálogo de modelos Apple de Servicios para elegir la compatibilidad de un accesorio (solo lectura). */
@Controller('admin/accessories')
export class AccessoryCompatibilityController {
  constructor(private auth: AuthService, private client: ServicesAccessoriesClient) {}

  @Get('compatible-models')
  async compatibleModels(@Headers('authorization') authHeader: string) {
    // Mismo personal que puede editar accesorios; no incluye costos ni datos privados.
    requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
    return this.client.compatibleModels();
  }
}
