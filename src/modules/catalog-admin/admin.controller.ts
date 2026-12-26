import { accessoryCodeFrom, commercialSkuSql } from '../../utils/accessory-sku';
import { withdrawAccessoryFromServices } from '../../utils/accessory-withdrawal';
import { normalizeCustomerContact } from '../../utils/customer-contact';
import { accessoryFields } from '../../utils/accessory-fields';
import { carryCompatibilityNotes, withoutCompatibilityNotes } from '../../utils/accessory-compatibility';
import { BadRequestException, ConflictException, ForbiddenException, Body, Controller, Get, Headers, Param, Post, Put, Query, UnauthorizedException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository, ILike, In, IsNull, Not } from 'typeorm';
import { randomUUID } from 'crypto';
import { StagedProduct } from '../../entities/staged-product.entity';
import { CatalogPublic } from '../../entities/catalog-public.entity';
import { CatalogProduct, IncludesKind, IphoneModel, KeyboardLayout, ProductCondition, SaleType } from '../../entities/catalog-product.entity';
import { CatalogView } from '../../entities/catalog-view.entity';
import { AuthService } from '../auth/auth.service';
import { PullSyncService } from '../sync/pull.service';
import { getAllowedIphoneModelsByNumber, ProductVersionConfig, validateProductBeforePublish } from '../../utils/product-validation';
import { SalesSyncService } from './sales-sync.service';
import { MALL_RATES, mallForPlace, saleDeliveryCost } from '../delivery/delivery-cost';
import { PurchaseRequestsService } from '../purchase-requests/purchase-requests.service';
import { runOnce } from '../../utils/run-once';
import { canDeleteDirectly, ownerUserIdForStaff, requireRole, sellerKind } from '../../utils/staff-auth';
import { frequentSalePlaces, normalizeSaleLocation } from '../../utils/sale-place';
import { assertStoreOwner, canSeeCostsOf, scopeForStaff } from '../../utils/sales-scope';
import { requireSyncSecret } from '../../utils/shared-secret';
import { nextSellerSkuNumber, normalizeSkuNumber, safeSellerProfile } from '../sellers/seller-profiles.store';
import { parsePurchaseCost, saleCostAmount, sellerUnitCost, withSellerCost } from '../sellers/seller-cost';
import { claimDeleteRequest, createDeleteRequest, DeleteAction, finishDeleteRequest, listDeleteRequests, loadDeleteRequest, releaseDeleteRequest, resolveDeleteRequest } from '../sellers/delete-requests.store';
import {
  activeReservationMessage, attachReservations, claimUnitsForPublish, closeReservationOnSale, ensureReservationsTable,
  restoreReservationOfSale, ReservationBlockedError, reservationPublishBlock,
} from '../reservations/reservations.store';

/** Repositorios con los que se escribe una publicación (transaccionales cuando hay unidades que reclamar). */
type PublishTx = { publicRepo: Repository<CatalogPublic>; stagedRepo: Repository<StagedProduct>; query: (sql: string, params?: unknown[]) => Promise<any> };

const SALE_TYPES = new Set(['PREVENTA', 'VENTA_SIMPLE', 'PROMOCION', 'OFERTA']);
const INCLUDES_VALUES = new Set(['Caja + Cubo + Cable', 'Caja + Cubo', 'Caja + Cable', 'Cubo + Cable', 'Caja sola', 'Cubo solo', 'Cable solo', 'Solo Cable', 'Ninguno', 'Otros']);
const IPHONE_INCLUDES_VALUES = new Set(['Caja + Cubo + Cable', 'Caja + Cubo', 'Caja + Cable', 'Cubo + Cable', 'Caja sola', 'Cubo solo', 'Cable solo', 'Solo Cable', 'Otros', 'Ninguno']);
const KEYBOARD_LAYOUTS = new Set(['Ingles', 'Espanol', 'Otro']);
const PRODUCT_CONDITIONS = new Set(['Nuevo', 'Usado', 'Open Box', 'Arreglado']);
const PRESENTATIONS = new Set(['sellado', 'abierto']);

/** 'sellado' | 'abierto' | null (no especificado). Cualquier otro valor se rechaza antes. */
function asPresentation(value: unknown): 'sellado' | 'abierto' | null {
  const raw = String(value ?? '').trim().toLowerCase();
  return PRESENTATIONS.has(raw) ? (raw as 'sellado' | 'abierto') : null;
}
const CATEGORIES = new Set(['macbook', 'macmini', 'imac', 'ipad', 'iphone', 'watch', 'airpods', 'accesorios', 'otros']);
const PRODUCT_VERSION_CONFIG_KEY = 'product_versions';

function clientPhotoUrl(value: unknown): string | null {
  const url = String(value || '').trim();
  if (!url) return null;
  if (url.startsWith('/clientes/') || /^https:\/\/[^\s]+$/i.test(url)) return url;
  throw new BadRequestException('invalid client photo URL');
}

function primaryImage(images: unknown): string | null {
  const image = Array.isArray(images) ? images[0] : null;
  return typeof image === 'string' && image.trim() ? image.trim() : null;
}

function validIncludedAccessories(value: unknown, category: unknown) {
  const raw = String(value || '').trim();
  if (!raw) return true;
  if (/^(?:ninguno|otros)$/i.test(raw)) return true;
  const tokens = raw.split('+').map((token) => token.trim()).filter(Boolean);
  if (!tokens.length) return false;
  const isWatch = /watch/i.test(String(category || ''));
  let hasCable = false;
  let hasStrap = false;
  let hasCube = false;
  for (const token of tokens) {
    if (/^caja(?:\s+sola)?$/i.test(token)) continue;
    if (/^(?:solo\s+)?cable(?:\s+(?:solo|original|fake|gen[eé]rico))?$/i.test(token)) {
      if (hasCable) return false;
      hasCable = true;
      continue;
    }
    if (/^correa(?:\s+(?:original|fake|gen[eé]rica))?$/i.test(token)) {
      if (!isWatch || hasStrap) return false;
      hasStrap = true;
      continue;
    }
    if (/^cubo(?:\s+(?:solo|original|fake|gen[eé]rico))?$/i.test(token)) {
      if (isWatch || hasCube) return false;
      hasCube = true;
      continue;
    }
    if (/^otros$/i.test(token)) continue;
    return false;
  }
  return true;
}

function asSaleType(value: string): SaleType {
  return value as SaleType;
}

function asProductCondition(value: string | null): ProductCondition | null {
  return value as ProductCondition | null;
}

function asIphoneModel(value: string | null): IphoneModel | null {
  return value as IphoneModel | null;
}

function asIncludesKind(value: string | null): IncludesKind | null {
  return value as IncludesKind | null;
}

function asKeyboardLayout(value: string | null): KeyboardLayout | null {
  return value as KeyboardLayout | null;
}

function slugify(value: unknown) {
  return String(value || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}+/gu, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
}

function parseNotes(value: unknown) {
  try {
    return typeof value === 'string' ? JSON.parse(value) : value || {};
  } catch {
    return {};
  }
}

function stringifyNotes(value: any) {
  try {
    return JSON.stringify(value || {});
  } catch {
    return '{}';
  }
}

function isAdminStaff(staff: any) {
  return String(staff?.role || '').toUpperCase() === 'ADMIN';
}

// El costo de compra (valor.costoTotal) llega desde servicios dentro de notes.
// Solo el administrador debe verlo en el inventario de Macsomenos.
function stripCostFromNotes(notes: unknown) {
  if (notes === null || notes === undefined || notes === '') return notes;
  const parsed = parseNotes(notes);
  if (!parsed || typeof parsed !== 'object') return notes;
  const copy: any = { ...parsed };
  delete copy.valor;
  delete copy.costoCompraUnitario;
  if (copy.specs && typeof copy.specs === 'object') {
    copy.specs = { ...copy.specs };
    delete copy.specs.valor;
  }
  return typeof notes === 'string' ? stringifyNotes(copy) : copy;
}

export function withoutCost<T>(row: T): T {
  const record = row as any;
  if (!record || typeof record !== 'object') return row;
  const safe = { ...record, notes: stripCostFromNotes(record.notes) };
  if (Array.isArray(record.accesorios_stock)) {
    safe.accesorios_stock = record.accesorios_stock.map((item: any) => {
      if (!item || typeof item !== 'object') return item;
      const { costoCompraUnitario: _cost, ...rest } = item;
      return rest;
    });
  }
  return safe;
}

/** Cada tienda ve solo sus costos: Macsomenos (admin) los suyos; un vendedor externo y su equipo, los de su tienda. */
function costsFor<T>(staff: any, row: T): T {
  const record = row as any;
  if (!record || typeof record !== 'object') return row;
  return canSeeCostsOf(staff, record.owner_user_id) ? row : withoutCost(row);
}

/**
 * Cantidad de una venta. Solo los accesorios sueltos (stock por lotes) admiten más de una unidad;
 * en equipos debe ser 1 o ausente. El importe (salePrice) siempre es el total de la venta.
 */
function saleQuantity(raw: unknown, accessoryStock: boolean): number {
  if (raw === undefined || raw === null || raw === '') return 1;
  const quantity = typeof raw === 'string' && /^d+$/.test(raw.trim()) ? Number(raw.trim()) : raw;
  if (typeof quantity !== 'number' || !Number.isSafeInteger(quantity) || quantity < 1 || quantity > 2147483647) {
    throw new BadRequestException('Cantidad inválida: indica un entero desde 1');
  }
  if (!accessoryStock && quantity !== 1) throw new BadRequestException('Solo los accesorios sueltos se venden por cantidad');
  return quantity;
}

function preserveCostInNotes(nextNotes: unknown, previousNotes: unknown) {
  const previous = parseNotes(previousNotes) || {};
  const next = parseNotes(nextNotes);
  if (!next || typeof next !== 'object') return nextNotes;
  const merged: any = { ...next };
  if (previous.valor !== undefined) merged.valor = previous.valor;
  if (previous.costoCompraUnitario !== undefined) merged.costoCompraUnitario = previous.costoCompraUnitario;
  if (previous.specs?.valor !== undefined) merged.specs = { ...(merged.specs || {}), valor: previous.specs.valor };
  return typeof nextNotes === 'string' ? stringifyNotes(merged) : merged;
}

function isSealedCondition(value: unknown) {
  const normalized = String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}+/gu, '');
  return normalized === 'nuevo' || normalized === 'sellado';
}

function withoutStockLinks(value: unknown) {
  const notes = { ...(parseNotes(value) || {}) };
  delete notes.linkedMainSku;
  delete notes.linkedMainTitle;
  delete notes.linkedSkus;
  delete notes.linkedSkuGroup;
  return notes;
}

function normalizeMsSku(value: unknown) {
  const raw = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) return '';
  if (/^MS-\d+$/.test(raw)) return raw;
  const number = raw.match(/\d+/)?.[0] || '';
  return number ? `MS-${number}` : raw;
}

function normalizeRepairSku(value: unknown) {
  const raw = String(value || '').trim().toUpperCase().replace(/\s+/g, '');
  if (!raw) return '';
  const preventa = raw.match(/^PREV[-_]*(?:SVC|MS)[-_]*(\d+)$/i);
  if (preventa) return `PREV-MS-${preventa[1]}`;
  const legacy = raw.match(/^(?:SVC|MS)[-_]*(\d+)$/i);
  if (legacy) return `MS-${legacy[1]}`;
  return raw;
}

function randomSkuToken() {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`.toUpperCase();
}

function manualSkuForSaleType(value: unknown, saleType: string) {
  const normalized = normalizeMsSku(value);
  if (normalized) return saleType === 'PREVENTA' ? `PREV-${normalized}` : normalized;
  return saleType === 'PREVENTA' ? `PREV-MS-${randomSkuToken()}` : `MS-${randomSkuToken()}`;
}

function promotionDiscountMode(notes: any, fallback?: unknown) {
  const raw = String(fallback ?? notes?.discountMode ?? notes?.discountType ?? 'percent').toLowerCase();
  return raw === 'amount' || raw === 'flat' || raw === 'soles' ? 'amount' : 'percent';
}

function promotionFinalPrice(price: number, discount: number, mode: string) {
  const computed = mode === 'amount' ? price - discount : price * (1 - discount / 100);
  return +Math.max(0, computed).toFixed(2);
}

export function saleDateValue(value: unknown, fallback = new Date(), now = new Date()) {
  const raw = String(value || '').trim();
  if (!raw) return fallback;
  const dayOnly = /^\d{4}-\d{2}-\d{2}$/.test(raw);
  const parsed = dayOnly ? new Date(`${raw}T12:00:00-05:00`) : new Date(raw);
  // Una venta de hoy registrada antes del mediodía no puede quedar en el futuro: Análisis no la contaría.
  const today = new Date(now.getTime() - 5 * 3600_000).toISOString().slice(0, 10);
  if (dayOnly && raw === today && parsed > now) return new Date(now);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function analyticsCategoryRank(value: unknown) {
  const key = String(value || '')
    .trim()
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}+/gu, '');
  const order: Record<string, number> = {
    macbook: 0,
    ipad: 1,
    ipads: 1,
    iphone: 2,
    iphones: 2,
    watch: 3,
    otros: 4,
    proximo: 5,
    proximos: 5,
    preventa: 5,
  };
  return order[key] ?? 99;
}

function analyticsDateIso(value: unknown) {
  if (!value) return '';
  const date = value instanceof Date ? value : new Date(String(value));
  return Number.isNaN(date.getTime()) ? '' : date.toISOString();
}

function analyticsLastViewedDesc(a: { lastViewedAt?: unknown }, b: { lastViewedAt?: unknown }) {
  const aTime = Date.parse(String(a.lastViewedAt || ''));
  const bTime = Date.parse(String(b.lastViewedAt || ''));
  return (Number.isFinite(bTime) ? bTime : 0) - (Number.isFinite(aTime) ? aTime : 0);
}

@Controller('admin')
export class AdminController {
  private soldRecordsReady: Promise<void> | null = null;

  constructor(
    private auth: AuthService,
    @InjectRepository(StagedProduct) private stagedRepo: Repository<StagedProduct>,
    @InjectRepository(CatalogPublic) private publicRepo: Repository<CatalogPublic>,
    @InjectRepository(CatalogProduct) private productRepo: Repository<CatalogProduct>,
    @InjectRepository(CatalogView) private viewRepo: Repository<CatalogView>,
    private pullSync: PullSyncService,
    private salesSync: SalesSyncService = null as any,
    private purchaseRequests: PurchaseRequestsService = null as any,
  ) {}

  private requireAdmin(authHeader?: string) {
    return requireRole(this.auth, authHeader, ['ADMIN']);
  }

  private requireStaff(authHeader?: string) {
    return requireRole(this.auth, authHeader, ['ADMIN', 'VENDEDOR']);
  }

  private assertStagedAccess(staff: any, staged: StagedProduct) {
    const expected = this.ownerUserIdForStaff(staff);
    const actual = staged.owner_user_id === null || staged.owner_user_id === undefined ? null : Number(staged.owner_user_id);
    if (actual !== expected) throw new ForbiddenException();
  }

  /** Ejecuta la escritura de publicación tras reclamar las unidades frente a reservas (ver claimUnitsForPublish). */
  private async inPublishClaim<T>(stagedIds: string[], write: (tx: PublishTx) => Promise<T>): Promise<T> {
    // Sin identificadores de unidad válidos no hay reservas que reclamar.
    if (!stagedIds.some((value) => /^[0-9a-f-]{36}$/i.test(String(value)))) {
      return write({ publicRepo: this.publicRepo, stagedRepo: this.stagedRepo, query: (sql, params) => this.publicRepo.manager.query(sql, params) });
    }
    await ensureReservationsTable(this.productRepo.manager);
    try {
      return await this.productRepo.manager.transaction(async (mgr: EntityManager) => {
        await claimUnitsForPublish(mgr, stagedIds);
        return write({ publicRepo: mgr.getRepository(CatalogPublic), stagedRepo: mgr.getRepository(StagedProduct), query: (sql, params) => mgr.query(sql, params) });
      });
    } catch (error) {
      if (error instanceof ReservationBlockedError) throw new BadRequestException(error.message);
      throw error;
    }
  }

  private ownerUserIdForStaff(staff: any): number | null {
    return ownerUserIdForStaff(staff);
  }

  private ownerUserIdForRecord(record: any): number | null {
    return record?.owner_user_id === null || record?.owner_user_id === undefined
      ? null
      : Number(record.owner_user_id);
  }

  private assertOwnedRecord(staff: any, record: any) {
    const expected = this.ownerUserIdForStaff(staff);
    const actual = this.ownerUserIdForRecord(record);
    if (actual !== expected) throw new ForbiddenException();
  }

  /**
   * Accesorios de stock que se entregan con la unidad vendida. Sin revisión de
   * Servicios no se envía nada. Si el cliente no manda selección se entregan
   * todos (marcados por defecto). La selección debe corresponder a la revisión
   * que se mostró; si la ficha cambió, Servicios la rechazaría.
   */
  private accesoriosStockSelection(unit: StagedProduct | null | undefined, body: any) {
    const revision = unit?.accesorios_stock_revision;
    if (revision === null || revision === undefined) return { ids: null as number[] | null, revision: null as number | null };
    const current = (Array.isArray(unit?.accesorios_stock) ? unit!.accesorios_stock : []).map((item) => Number(item?.productoId));
    // En stock sellado el backend puede vender otra unidad del grupo distinta a
    // la mostrada en el modal: sus accesorios nunca se revisaron.
    const shownUnitId = String(body?.accesoriosStockUnitId ?? '').trim();
    if (shownUnitId && unit && shownUnitId !== String(unit.id)) {
      if (!current.length) return { ids: [] as number[], revision };
      const names = (unit.accesorios_stock || []).map((item) => item?.nombre).filter(Boolean).join(', ');
      throw new ConflictException(`La unidad que se venderá (${unit.sku || 'otra unidad'}) lleva otros accesorios incluidos: ${names}. Véndela desde su propia fila para revisarlos.`);
    }
    const rawIds = body?.accesoriosStockIds;
    if (rawIds === undefined || rawIds === null) {
      // Si el cliente sí abrió el modal (manda la unidad) pero no la selección, la ficha cambió mientras tanto: hay que revisarla.
      if (shownUnitId && current.length) throw new ConflictException('Los accesorios incluidos cambiaron. Vuelve a abrir la venta para revisarlos.');
      if (shownUnitId) return { ids: [] as number[], revision };
      return { ids: current, revision };
    }
    const shownRevision = body?.accesoriosStockRevision;
    if (!Array.isArray(rawIds) || rawIds.some((id: unknown) => !Number.isSafeInteger(id) || (id as number) < 1)
      || new Set(rawIds).size !== rawIds.length || !Number.isSafeInteger(shownRevision)) {
      throw new BadRequestException('Selección de accesorios incluidos inválida');
    }
    if (shownRevision !== revision || rawIds.some((id: number) => !current.includes(id))) {
      throw new ConflictException('Los accesorios incluidos cambiaron. Vuelve a abrir la venta para revisarlos.');
    }
    return { ids: rawIds as number[], revision };
  }

  private async ensureCartAvailable() {
    const rows = await this.productRepo.manager.query(`SELECT to_regclass('public.cart_items') as name`);
    if (!rows?.[0]?.name) throw new BadRequestException('cart not available');
  }

  private ensureSoldRecordsTable() {
    if (!this.soldRecordsReady) {
      const mgr = this.productRepo.manager;
      this.soldRecordsReady = (async () => {
        await mgr.query(`CREATE TABLE IF NOT EXISTS sold_records (
          id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
          product_id uuid NOT NULL,
          sku text,
          sale_price numeric(12,2) NOT NULL DEFAULT 0,
          sold_at timestamptz NOT NULL DEFAULT now(),
          created_at timestamptz NOT NULL DEFAULT now()
        )`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS customer_name text NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS customer_phone text NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS product_title text NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS customer_kind text NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS sale_place_type text NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS sale_location text NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS exchange_rate numeric(10,4) NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS owner_user_id integer NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS client_photo_url text NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS product_image_url text NULL`);
        // La foto del cliente se publica en la portada salvo que el equipo la oculte.
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS client_photo_public boolean NOT NULL DEFAULT true`);
        // Accesorios de stock entregados con el equipo y revisión de la ficha mostrada.
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS accesorios_stock_ids jsonb NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS accesorios_stock_revision integer NULL`);
        // Accesorios sueltos vendidos por cantidad y lo que Servicios confirmó entregar con el equipo.
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS quantity integer NOT NULL DEFAULT 1`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS accesorios_desglose jsonb NULL`);
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS accesorios_confirmados_at timestamptz NULL`);
        // Costo de la venta (vendedor externo): se copia del costo de la unidad al vender, para la ganancia.
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS cost_amount numeric(14,2) NULL`);
        // Entrega cobrada al cliente: valor aparte, nunca dentro de sale_price.
        await mgr.query(`ALTER TABLE sold_records ADD COLUMN IF NOT EXISTS delivery_cost numeric(12,2) NULL`);
      })().catch((error) => {
        this.soldRecordsReady = null;
        throw error;
      });
    }
    return this.soldRecordsReady;
  }

  private ensureContactRequestsTable() {
    return runOnce('admin:contact_requests', async () => {
      const mgr = this.productRepo.manager;
      await mgr.query(`CREATE TABLE IF NOT EXISTS contact_requests (
        id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
        cart_id text NOT NULL,
        request_type text NOT NULL DEFAULT 'purchase',
        product_id uuid NULL,
        product_title text NOT NULL,
        product_color text NULL,
        product_price numeric(12,2) NOT NULL DEFAULT 0,
        customer_name text NOT NULL,
        customer_phone text NOT NULL,
        location_scope text NOT NULL,
        location_value text NOT NULL,
        metadata jsonb NULL,
        owner_user_id integer NULL,
        created_at timestamptz NOT NULL DEFAULT now()
      )`);
      await mgr.query(`ALTER TABLE contact_requests ADD COLUMN IF NOT EXISTS owner_user_id integer NULL`);
    });
  }

  private ensurePossibleClientsTable() {
    return runOnce('admin:possible_clients', async () => {
      const mgr = this.productRepo.manager;
      await mgr.query(`CREATE TABLE IF NOT EXISTS possible_clients (
        id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
        source_request_id uuid NULL UNIQUE,
        cart_id text NULL,
        request_type text NULL,
        product_id uuid NULL,
        product_title text NULL,
        product_color text NULL,
        product_price numeric(12,2) NOT NULL DEFAULT 0,
        customer_name text NOT NULL,
        customer_phone text NOT NULL,
        location_scope text NULL,
        location_value text NULL,
        status text NOT NULL DEFAULT 'pending',
        customer_kind text NULL,
        sale_place_type text NULL,
        sale_location text NULL,
        metadata jsonb NULL,
        owner_user_id integer NULL,
        purchased_at timestamptz NULL,
        created_at timestamptz NOT NULL DEFAULT now(),
        updated_at timestamptz NOT NULL DEFAULT now()
      )`);
      await mgr.query(`ALTER TABLE possible_clients ADD COLUMN IF NOT EXISTS owner_user_id integer NULL`);
      await mgr.query(`ALTER TABLE possible_clients ADD COLUMN IF NOT EXISTS sale_id uuid NULL`);
      await mgr.query(`ALTER TABLE possible_clients ADD COLUMN IF NOT EXISTS client_photo_url text NULL`);
      await mgr.query(`ALTER TABLE possible_clients ADD COLUMN IF NOT EXISTS product_image_url text NULL`);
      await mgr.query(`CREATE INDEX IF NOT EXISTS idx_possible_clients_status ON possible_clients(status)`);
      await mgr.query(`CREATE INDEX IF NOT EXISTS idx_possible_clients_created_at ON possible_clients(created_at DESC)`);
    });
  }

  private ensureCatalogViewsTable() {
    return runOnce('admin:catalog_views', async () => {
      await this.viewRepo.manager.query(`
        CREATE TABLE IF NOT EXISTS catalog_views (
          id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
          product_id uuid NOT NULL,
          product_slug text NOT NULL,
          product_title text NULL,
          category text NULL,
          session_id text NOT NULL,
          path text NULL,
          created_at timestamptz NOT NULL DEFAULT now()
        )
      `);
      await this.viewRepo.manager.query(`CREATE INDEX IF NOT EXISTS idx_catalog_views_product_id ON catalog_views(product_id)`);
      await this.viewRepo.manager.query(`CREATE INDEX IF NOT EXISTS idx_catalog_views_category ON catalog_views(category)`);
      await this.viewRepo.manager.query(`CREATE INDEX IF NOT EXISTS idx_catalog_views_created_at ON catalog_views(created_at DESC)`);
      await this.viewRepo.manager.query(`CREATE INDEX IF NOT EXISTS idx_catalog_views_session_id ON catalog_views(session_id)`);
    });
  }

  @Get('staged')
  async listStaged(
    @Headers('authorization') authHeader: string,
    @Query('q') q?: string,
    @Query('status') status?: string,
    @Query('page') page = '1',
    @Query('pageSize') pageSize = '20',
  ) {
    const staff = this.requireStaff(authHeader);
    const privateSellerInventory = String(staff.role || '').toUpperCase() === 'VENDEDOR' && !staff.canViewServiceInventory;
    const visibleOwnerUserId = this.ownerUserIdForStaff(staff);
    // La sincronización general ya no bloquea la carga del panel ni cada guardado.
    if (!privateSellerInventory) this.pullSync.triggerStagedSync?.();

    const where: any = {};
    if (q) {
      const code = accessoryCodeFrom(q);
      const term = `%${code ? `ACC-${code}` : String(q).trim()}%`;
      const query = this.stagedRepo
        .createQueryBuilder('staged')
        .where(`(staged.title ILIKE :term OR ${commercialSkuSql('staged')} ILIKE :term)`, { term });
      if (visibleOwnerUserId === null) query.andWhere('staged.owner_user_id IS NULL');
      else query.andWhere('staged.owner_user_id = :ownerUserId', { ownerUserId: visibleOwnerUserId });
      if (status) query.andWhere('staged.status = :status', { status });
      else query.andWhere('staged.status NOT IN (:...hidden)', { hidden: ['published', 'hidden', 'sold'] });
      query.orderBy('staged.updated_at', 'DESC');
      const allRows = ['all', 'todos', '0', '-1'].includes(String(pageSize).toLowerCase());
      if (!allRows) {
        const take = Math.min(100, Math.max(1, parseInt(String(pageSize))));
        query.take(take).skip((Math.max(1, parseInt(String(page))) - 1) * take);
      }
      const [found, total] = await query.getManyAndCount();
      const items = await attachReservations(this.productRepo.manager, found);
      return { items: items.map((row) => costsFor(staff, row)), total };
    }
    if (status) where.status = status;
    else where.status = Not(In(['published', 'hidden', 'sold'] as any) as any);
    where.owner_user_id = visibleOwnerUserId === null ? IsNull() : visibleOwnerUserId;
    const allRows = ['all', 'todos', '0', '-1'].includes(String(pageSize).toLowerCase());
    const options: any = { where, order: { updated_at: 'DESC' as any } };
    if (!allRows) {
      const take = Math.min(100, Math.max(1, parseInt(String(pageSize))));
      const skip = (Math.max(1, parseInt(String(page))) - 1) * take;
      options.take = take;
      options.skip = skip;
    }
    const [found, total] = await this.stagedRepo.findAndCount(options);
    // Cada unidad lleva su reserva activa (o null): el inventario cambia sus botones si está reservada.
    const items = await attachReservations(this.productRepo.manager, found);
    return { items: items.map((row) => costsFor(staff, row)), total };
  }

  @Get('sync/status')
  syncStatus(@Headers('authorization') authHeader: string) {
    this.requireAdmin(authHeader);
    return { ok: true, status: this.pullSync.getStatus() };
  }

  @Post('sync/run')
  async runSyncNow(@Headers('authorization') authHeader: string) {
    this.requireAdmin(authHeader);
    const result = await this.pullSync.syncStaged();
    return { ok: true, result, status: this.pullSync.getStatus() };
  }

  @Post('staged/manual')
  async createManualStaged(@Headers('authorization') authHeader: string, @Body() body: any) {
    const staff = this.requireStaff(authHeader);

    const rawCategory = String(body?.category || 'otros').toLowerCase();
    const category = CATEGORIES.has(rawCategory) ? rawCategory : 'otros';
    if (category === 'accesorios' && body?.stock !== undefined && (!Number.isSafeInteger(Number(body.stock)) || Number(body.stock) < 0 || Number(body.stock) > 2147483647)) throw new BadRequestException('invalid accessory stock');
    const rawSaleType = String(body?.sale_type ?? body?.saleType ?? 'PREVENTA').toUpperCase();
    const saleType = SALE_TYPES.has(rawSaleType) ? rawSaleType : 'PREVENTA';
    const title = String(body?.title || 'Preventa').trim() || 'Preventa';

    const ownerUserId = this.ownerUserIdForStaff(staff);
    // Vendedor externo con código propio: SKU «CODIGO-número» (el número que ponga o el siguiente libre).
    const sellerPrefix = ownerUserId !== null && category !== 'accesorios'
      ? (await safeSellerProfile(this.productRepo.manager, ownerUserId))?.sku_prefix || null
      : null;
    let sellerSkuNumber: string | null = null;
    if (sellerPrefix) {
      try {
        sellerSkuNumber = normalizeSkuNumber(body?.sku, sellerPrefix);
      } catch (error) {
        throw new BadRequestException(error instanceof Error ? error.message : 'SKU no válido');
      }
    }
    // La lista manual solo entra por el campo saneado modelosCompatibles; la de Servicios, solo por snapshot.
    const incomingNotes = typeof body?.notes === 'string' ? withoutCompatibilityNotes(parseNotes(body.notes)) : null;
    const accessory = category === 'accesorios' ? accessoryFields(body, incomingNotes || {}) : {};
    if (category === 'accesorios') {
      if (!String(body?.title || '').trim()) throw new BadRequestException('Título requerido');
      if (!Number.isFinite(Number(body?.price)) || Number(body.price) <= 0) throw new BadRequestException('Precio inválido');
      if (!accessory.product_condition) throw new BadRequestException('Estado requerido');
    }
    const created = this.stagedRepo.create({
      source_id: randomUUID(),
      sku: '',
      title,
      price: String(Number(body?.price || 0) || 0),
      stock: category === 'accesorios' ? Number(body?.stock ?? 1) : Math.max(1, Number(body?.stock || 1) || 1),
      status: 'draft' as any,
      category,
      tags: null,
      images: Array.isArray(body?.images) ? body.images : [],
      notes: incomingNotes ? JSON.stringify(incomingNotes) : null,
      sale_type: saleType,
      ...accessory,
      owner_user_id: ownerUserId,
    });
    const explicitSku = sellerPrefix ? Boolean(sellerSkuNumber) : Boolean(body?.sku);
    // Comprobar y guardar el SKU bajo un candado: dos altas simultáneas no pueden quedarse con el mismo número.
    const persist = async (staged: Repository<StagedProduct>, products: Repository<CatalogProduct>, db: { query: (sql: string, params?: unknown[]) => Promise<any> }) => {
      const skuFor = async (attempt: number) => sellerPrefix
        ? `${sellerPrefix}-${sellerSkuNumber ?? (await nextSellerSkuNumber(db, sellerPrefix, attempt))}`
        : manualSkuForSaleType(attempt === 0 ? body?.sku : '', saleType);
      let sku = await skuFor(0);
      for (let tries = 0; tries < 10; tries += 1) {
        const existingProduct = await products.findOne({ where: { sku } });
        const existingStaged = await staged.findOne({ where: { sku } });
        if (!existingProduct && !existingStaged) break;
        if (explicitSku) throw new BadRequestException('SKU ya existe');
        sku = await skuFor(tries + 1);
        if (tries === 9) throw new BadRequestException('SKU no disponible');
      }
      return staged.save({ ...created, sku });
    };
    const manager: any = this.stagedRepo.manager;
    const item = typeof manager?.transaction === 'function'
      ? await manager.transaction(async (mgr: EntityManager) => {
        await mgr.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['staged-manual-sku']);
        return persist(mgr.getRepository(StagedProduct), mgr.getRepository(CatalogProduct), mgr);
      })
      : await persist(this.stagedRepo, this.productRepo, this.productRepo.manager);
    return { ok: true, item };
  }

  @Put('staged/:id')
  async updateStaged(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const staff = this.requireStaff(authHeader);
    if (body && Object.prototype.hasOwnProperty.call(body, 'status')) {
      throw new BadRequestException('Use the publish, sold or delete operation to change product status');
    }
    const allowed = [
      'title',
      'price',
      'category',
      'tags',
      'notes',
      'images',
      'stock',
      'iphone_model',
      'iphone_number',
      'storage_gb',
      'battery_cycles',
      'battery_health',
      'color',
      'includes',
      'includes_extra',
      'keyboard_layout',
      'variant_group',
      'sale_type',
      'discount',
      'final_price',
      'min_offer_price',
      'product_condition',
    ];
    const patch: any = {};
    for (const k of allowed) if (k in body) patch[k] = body[k];
    // map camelCase to snake_case
    if ('saleType' in body) patch.sale_type = body.saleType;
    if ('salePrice' in body) patch.price = body.salePrice;
    if ('iphoneModel' in body) patch.iphone_model = body.iphoneModel;
    if ('iphoneNumber' in body) patch.iphone_number = body.iphoneNumber;
    if ('storageGb' in body) patch.storage_gb = body.storageGb;
    if ('batteryCycles' in body) patch.battery_cycles = body.batteryCycles;
    if ('batteryHealth' in body) patch.battery_health = body.batteryHealth;
    if ('color' in body) patch.color = body.color;
    if ('includesExtra' in body) patch.includes_extra = body.includesExtra;
    if ('keyboardLayout' in body) patch.keyboard_layout = body.keyboardLayout;
    if ('variantGroup' in body) patch.variant_group = body.variantGroup;
    if ('finalPrice' in body) patch.final_price = body.finalPrice;
    if ('minOfferPrice' in body) patch.min_offer_price = body.minOfferPrice;
    if ('discount' in body) patch.discount = body.discount;
    if ('productCondition' in body) patch.product_condition = body.productCondition;
    if ('presentation' in body) {
      const raw = body.presentation === '' || body.presentation === undefined ? null : body.presentation;
      if (raw !== null && !PRESENTATIONS.has(String(raw).toLowerCase())) throw new BadRequestException('invalid presentation');
      patch.presentation = asPresentation(raw);
    }

    const staged = await this.stagedRepo.findOne({ where: { id } });
    if (!staged) throw new BadRequestException('not found');
    this.assertStagedAccess(staff, staged);

    const category = String(patch.category ?? staged.category ?? '').toLowerCase();
    if (category === 'accesorios') {
      if (!String(patch.title ?? staged.title ?? '').trim()) throw new BadRequestException('Título requerido');
      const price = Number(patch.price ?? staged.price);
      if (!Number.isFinite(price) || price <= 0) throw new BadRequestException('Precio inválido');
      if (body.accessoryCosts !== undefined && !canSeeCostsOf(staff, staged.owner_user_id)) {
        throw new ForbiddenException('Sin permiso para editar costos');
      }
      if ('notes' in patch) patch.notes = JSON.stringify(carryCompatibilityNotes(parseNotes(patch.notes), parseNotes(staged.notes), { sku: staged.sku }));
      Object.assign(patch, accessoryFields(body, parseNotes(patch.notes ?? staged.notes) || {}));
      // Datos comerciales editados aquí: los siguientes envíos de Servicios ya no los reemplazan.
      const edited = ['title', 'price', 'product_condition', 'presentation'].some((key) => key in patch);
      if (/^acc-/i.test(String(staged.sku || '')) && (edited || ('notes' in patch && parseNotes(staged.notes)?.accessoryEdited === true))) {
        patch.notes = JSON.stringify({ ...(parseNotes(patch.notes ?? staged.notes) || {}), accessoryEdited: true });
      }
    }
    const saleType = String(patch.sale_type ?? staged.sale_type ?? '').toUpperCase();
    const patchNotes = parseNotes(patch.notes ?? staged.notes);
    const iphoneModel = patch.iphone_model ?? staged.iphone_model;
    const iphoneNumber = patch.iphone_number ?? staged.iphone_number;
    const storageGb = patch.storage_gb ?? staged.storage_gb;
    const batteryHealth = patch.battery_health ?? staged.battery_health;
    const color = patch.color ?? staged.color;
    const includes = patch.includes ?? staged.includes;
    const includesExtra = patch.includes_extra ?? staged.includes_extra;
    const productCondition = patch.product_condition ?? staged.product_condition;
    const versionConfig = await this.loadProductVersionConfig();

    if (saleType && !SALE_TYPES.has(saleType)) throw new BadRequestException('invalid sale_type');
    if (saleType) patch.sale_type = saleType;
    if (includes && !INCLUDES_VALUES.has(String(includes)) && !validIncludedAccessories(includes, category)) {
      throw new BadRequestException(`invalid includes: ${String(includes)}`);
    }
    if (patch.keyboard_layout && !KEYBOARD_LAYOUTS.has(String(patch.keyboard_layout))) {
      throw new BadRequestException('invalid keyboard_layout');
    }
    if (productCondition && !PRODUCT_CONDITIONS.has(String(productCondition))) {
      throw new BadRequestException('invalid product_condition');
    }
    // La presentación (sellado/abierto) solo describe equipos nuevos; Open Box
    // y Usado ya implican caja abierta y se guardan como «no especificado».
    if (productCondition && productCondition !== 'Nuevo' && ('presentation' in patch || staged.presentation)) patch.presentation = null;

    if (category === 'iphone') {
      if (!iphoneModel) throw new BadRequestException('iphone_model required');
      if (!iphoneNumber) throw new BadRequestException('iphone_number required');
      if (!storageGb) throw new BadRequestException('storage_gb required');
      if (saleType !== 'PREVENTA' && productCondition !== 'Nuevo' && (batteryHealth === undefined || batteryHealth === null || batteryHealth === '')) {
        throw new BadRequestException('battery_health required');
      }
      if (!color) throw new BadRequestException('color required');
      if (saleType !== 'PREVENTA' && productCondition !== 'Nuevo' && !includes) throw new BadRequestException('includes required');
      if (saleType !== 'PREVENTA' && productCondition !== 'Nuevo' && includes && !IPHONE_INCLUDES_VALUES.has(String(includes)) && !validIncludedAccessories(includes, category)) {
        throw new BadRequestException('includes invalid for iphone');
      }
      if (!isFinite(Number(iphoneNumber)) || Number(iphoneNumber) <= 0) {
        throw new BadRequestException('iphone_number invalid');
      }
      if (!isFinite(Number(storageGb)) || Number(storageGb) <= 0) {
        throw new BadRequestException('storage_gb invalid');
      }
      const allowedModels = getAllowedIphoneModelsByNumber(iphoneNumber, versionConfig);
      if (allowedModels.length && !allowedModels.includes(String(iphoneModel))) {
        throw new BadRequestException('iphone_model invalid for iphone_number');
      }
    }
    if (saleType !== 'PREVENTA' && productCondition !== 'Nuevo' && /(?:^|\+)\s*Otros\s*(?:$|\+)/i.test(String(includes || '')) && !includesExtra) {
      throw new BadRequestException('includes_extra required');
    }
    if (category === 'accesorios' && (!Number.isSafeInteger(Number(patch.stock ?? staged.stock)) || Number(patch.stock ?? staged.stock) < 0 || Number(patch.stock ?? staged.stock) > 2147483647)) throw new BadRequestException('invalid accessory stock');
    if (category !== 'accesorios' && productCondition && productCondition !== 'Nuevo') {
      const stockNum = Number(patch.stock ?? staged.stock ?? 0);
      if (stockNum !== 1) throw new BadRequestException('stock must be 1 for condition');
    }
    if (saleType === 'PROMOCION') {
      const discount = patch.discount ?? staged.discount;
      if (discount === undefined || discount === null || discount === '') throw new BadRequestException('discount required');
      const price = Number(patch.price ?? staged.price ?? 0);
      const d = Number(discount || 0);
      const mode = promotionDiscountMode(patchNotes, body?.discountMode ?? body?.discountType);
      if (mode === 'percent' && d > 100) throw new BadRequestException('discount percent invalid');
      if (mode === 'amount' && d > price) throw new BadRequestException('discount amount greater than price');
      const finalPrice = promotionFinalPrice(price, d, mode);
      if (isFinite(finalPrice)) patch.final_price = String(finalPrice);
    }
    if (saleType === 'OFERTA') {
      const minOffer = patch.min_offer_price ?? staged.min_offer_price;
      if (minOffer === undefined || minOffer === null || minOffer === '') throw new BadRequestException('min_offer_price required');
      const price = Number(patch.price ?? staged.price ?? 0);
      const min = Number(minOffer || 0);
      if (price && min > price) throw new BadRequestException('min_offer_price greater than price');
    }
    if (saleType === 'PREVENTA' || saleType === 'VENTA_SIMPLE') {
      patch.discount = null;
      patch.final_price = null;
      patch.min_offer_price = null;
    }

    // Precio de costo de un producto de tienda (vendedor externo): solo lo registra esa tienda (el vendedor
    // o su equipo, vinculado a él) y solo con el campo purchaseCost. Guardar las notas sin ese campo deja el
    // costo como estaba: no se puede poner ni borrar un costo «colándolo» en las notas.
    const accessoryRow = category === 'accesorios';
    let sellerCost: number | null | undefined;
    let backfillSales: ((db: { query: (sql: string, params?: unknown[]) => Promise<any> }) => Promise<unknown>) | null = null;
    if (body && Object.prototype.hasOwnProperty.call(body, 'purchaseCost')) {
      const kind = sellerKind(staff);
      if (staged.owner_user_id == null || (kind !== 'external' && kind !== 'team') || !canSeeCostsOf(staff, staged.owner_user_id)) {
        throw new ForbiddenException('Solo la tienda dueña del producto registra su precio de costo');
      }
      sellerCost = parsePurchaseCost(body.purchaseCost);
      if (sellerCost !== null) {
        // Ventas ya registradas de esta unidad (desde que existe) que aún no tenían costo: se completan con este,
        // en la misma transacción que guarda el costo.
        await this.ensureSoldRecordsTable();
        const cost = sellerCost;
        backfillSales = (db) => db.query(
          `UPDATE sold_records SET cost_amount = round($1::numeric * GREATEST(quantity, 1), 2)
            WHERE owner_user_id = $2 AND LOWER(COALESCE(sku, '')) = LOWER($3) AND COALESCE(sku, '') <> ''
              AND cost_amount IS NULL AND sold_at >= COALESCE($4::timestamptz, '-infinity'::timestamptz)`,
          [cost, Number(staged.owner_user_id), staged.sku || '', staged.created_at ?? null],
        );
      }
    } else if (staged.owner_user_id != null && 'notes' in patch && body.accessoryCosts === undefined) {
      sellerCost = sellerUnitCost(staged.notes, accessoryRow);
    }
    if (sellerCost !== undefined) {
      patch.notes = JSON.stringify(withSellerCost(parseNotes(patch.notes ?? staged.notes), sellerCost, accessoryRow));
    }

    if (!isAdminStaff(staff) && 'notes' in patch && staged.owner_user_id == null) {
      // El vendedor recibió las notas sin costo; no debe borrarlo al guardar.
      patch.notes = preserveCostInNotes(patch.notes, staged.notes);
    }
    if (category === 'accesorios' && 'notes' in patch && staged.sku) {
      // Un snapshot de Servicios puede haber cambiado las notas desde la lectura de arriba: con el mismo candado
      // que syncAccessory se relee la fila y las claves que no son del navegador se toman de lo guardado.
      await this.stagedRepo.manager.transaction(async (em) => {
        await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['accessory:' + staged.sku]);
        const fresh = await em.getRepository(StagedProduct).findOne({ where: { id } });
        if (fresh) {
          let next = carryCompatibilityNotes(parseNotes(patch.notes), parseNotes(fresh.notes), { sku: fresh.sku, manualFromIncoming: body.modelosCompatibles !== undefined });
          if (!isAdminStaff(staff) && fresh.owner_user_id == null) next = parseNotes(preserveCostInNotes(next, fresh.notes));
          // Lo guardado no debe pisar el costo decidido arriba para un producto de tienda.
          if (sellerCost !== undefined) next = withSellerCost(next, sellerCost, true);
          patch.notes = JSON.stringify(next);
        }
        await em.getRepository(StagedProduct).update({ id }, patch);
        if (backfillSales) await backfillSales(em);
      });
      return { ok: true };
    }
    const txManager: any = this.stagedRepo.manager;
    if (backfillSales && typeof txManager?.transaction === 'function') {
      const backfill = backfillSales;
      await txManager.transaction(async (em: EntityManager) => {
        await em.getRepository(StagedProduct).update({ id }, patch);
        await backfill(em);
      });
      return { ok: true };
    }
    await this.stagedRepo.update({ id }, patch);
    if (backfillSales) await backfillSales(this.productRepo.manager);
    return { ok: true };
  }

  @Post('staged/:id/delete')
  async deleteStaged(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body?: any) {
    const staff = this.requireStaff(authHeader);
    const staged = await this.stagedRepo.findOne({ where: { id } });
    if (!staged) throw new BadRequestException('not found');
    // El admin borra cualquier ficha; un vendedor, solo las de su ámbito.
    if (sellerKind(staff) !== 'admin') this.assertStagedAccess(staff, staged);
    this.assertDeletableStaged(staged);
    const reservedMessage = await activeReservationMessage(this.productRepo.manager, id);
    if (reservedMessage) throw new BadRequestException(reservedMessage);
    if (!canDeleteDirectly(staff)) {
      // Afiliado o cuenta de equipo: no borra; pide la eliminación a quien la aprueba.
      return this.requestDeletion(staff, { action: 'delete', stagedId: staged.id, sku: staged.sku, title: staged.title || staged.sku || 'Producto', reason: body?.reason });
    }
    return this.performDeleteStaged(staged);
  }

  private assertDeletableStaged(staged: StagedProduct) {
    if (String(staged.status || '').toLowerCase() === 'published') {
      throw new BadRequestException('cannot delete published staged');
    }
  }

  private async requestDeletion(staff: any, input: { action: DeleteAction; stagedId?: string | null; productId?: string | null; sku?: string | null; title: string; reason?: unknown }) {
    const ownerUserId = this.ownerUserIdForStaff(staff);
    const { request, created } = await createDeleteRequest(this.productRepo.manager, {
      ...input,
      reason: input.reason ? String(input.reason) : null,
      ownerUserId,
      requestedBy: Number(staff.sub) || null,
      requestedByName: staff.username || null,
    });
    return { ok: true, requested: true, alreadyRequested: !created, approver: ownerUserId === null ? 'admin' : 'seller', request };
  }

  /** Elimina la ficha del inventario (accesorios: se retiran de Servicios y se ocultan). */
  private async performDeleteStaged(staged: StagedProduct) {
    const id = staged.id;
    if (staged.category === 'accesorios') {
      // Solo los accesorios de Macsomenos viven también en Servicios.
      if (this.ownerUserIdForRecord(staged) === null) await withdrawAccessoryFromServices(staged.sku);
      await this.stagedRepo.update({ id }, { status: 'hidden' as any, stock: 0 });
      const product = await this.productRepo.findOne({ where: { sku: staged.sku } });
      if (product) {
        await this.productRepo.update({ id: product.id }, { status: 'hidden' as any, stock: 0 });
        await this.publicRepo.update({ product_id: product.id }, { is_published: false });
      }
      return { ok: true };
    }
    const manager: any = this.stagedRepo.manager;
    if (typeof manager?.transaction === 'function') {
      await manager.transaction(async (mgr: EntityManager) => {
        await this.lockStagedForChange(mgr, id, 'delete');
        await mgr.getRepository(StagedProduct).delete({ id });
      });
      return { ok: true };
    }
    await this.stagedRepo.delete({ id });
    return { ok: true };
  }

  /** Solicitudes de eliminar/despublicar que aprueba quien llama: el admin (Macsomenos) o el vendedor externo (su equipo). */
  @Get('delete-requests')
  async listDeleteRequestsForApprover(@Headers('authorization') authHeader: string, @Query('status') status?: string) {
    const staff = this.requireStaff(authHeader);
    const scope = this.approverScope(staff);
    const view = ['pending', 'approved', 'rejected'].includes(String(status)) ? String(status) : 'pending';
    return { items: await listDeleteRequests(this.productRepo.manager, scope, view) };
  }

  @Post('delete-requests/:id/approve')
  async approveDeleteRequest(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const staff = this.requireStaff(authHeader);
    const scope = this.approverScope(staff);
    const request = await loadDeleteRequest(this.productRepo.manager, id, scope);
    if (!request) throw new BadRequestException('Solicitud no encontrada.');
    // Se reserva antes de actuar: un rechazo simultáneo ya no puede cerrarla mientras se borra.
    if (!(await claimDeleteRequest(this.productRepo.manager, request.id))) throw new BadRequestException('La solicitud ya fue resuelta.');
    try {
      if (request.action === 'delete') {
        const staged = await this.stagedRepo.findOne({ where: { id: request.staged_id } });
        if (staged) {
          // Se vuelve a comprobar todo: la ficha pudo publicarse o reservarse después de la solicitud.
          if (this.ownerUserIdForRecord(staged) !== scope) throw new ForbiddenException();
          this.assertDeletableStaged(staged);
          const reservedMessage = await activeReservationMessage(this.productRepo.manager, staged.id);
          if (reservedMessage) throw new BadRequestException(reservedMessage);
          await this.performDeleteStaged(staged);
        }
      } else {
        // También se revalida: el equipo pudo venderse, reservarse o retirarse mientras esperaba.
        await this.performUnpublish(request.product_id, { strict: true, ownerUserId: scope });
      }
    } catch (error) {
      await releaseDeleteRequest(this.productRepo.manager, request.id);
      throw error;
    }
    await finishDeleteRequest(this.productRepo.manager, request.id, Number(staff.sub) || null);
    return { ok: true };
  }

  @Post('delete-requests/:id/reject')
  async rejectDeleteRequest(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const staff = this.requireStaff(authHeader);
    const request = await loadDeleteRequest(this.productRepo.manager, id, this.approverScope(staff));
    if (!request) throw new BadRequestException('Solicitud no encontrada.');
    if (!(await resolveDeleteRequest(this.productRepo.manager, request.id, 'rejected', Number(staff.sub) || null))) {
      throw new BadRequestException('La solicitud ya fue resuelta.');
    }
    return { ok: true };
  }

  /** null = el admin aprueba lo de Macsomenos; número = el vendedor externo aprueba lo de su equipo. */
  private approverScope(staff: any): number | null {
    const kind = sellerKind(staff);
    if (kind === 'admin') return null;
    if (kind === 'external') return Number(staff.sub);
    throw new ForbiddenException('Solo el administrador o el vendedor dueño aprueban eliminaciones.');
  }

  @Post('staged/:id/sold')
  async markStagedSold(
    @Headers('authorization') authHeader: string,
    @Param('id') id: string,
    @Body() body?: any,
  ) {
    const staff = this.requireStaff(authHeader);
    const staged = await this.stagedRepo.findOne({ where: { id } });
    if (!staged) throw new BadRequestException('staged product not found');
    this.assertStagedAccess(staff, staged);
    const stagedStatus = String(staged.status || '').toLowerCase();
    if (stagedStatus === 'published' || stagedStatus === 'hidden') {
      throw new BadRequestException('El producto no se puede vender desde inventario en su estado actual');
    }

    const soldAt = saleDateValue(body?.saleDate);
    if (!soldAt) throw new BadRequestException('invalid sale date');
    const explicitSalePrice = body?.salePrice;
    const parsedSalePrice = explicitSalePrice === undefined || explicitSalePrice === null || explicitSalePrice === ''
      ? Number.NaN
      : Number(explicitSalePrice);
    const accessoryUnit = String(staged.category || '').toLowerCase() === 'accesorios';
    const quantity = saleQuantity(body?.cantidad, accessoryUnit);
    // En accesorios el importe es el total de la venta; sin importe explícito, precio unitario por cantidad.
    const fallbackPrice = Number(staged.price || 0) * quantity;
    const price = Number.isFinite(parsedSalePrice) ? parsedSalePrice : (Number.isFinite(fallbackPrice) ? fallbackPrice : 0);
    if (price < 0) throw new BadRequestException('invalid sale price');
    const rawExchangeRate = body?.exchangeRate;
    const exchangeRate = rawExchangeRate === undefined || rawExchangeRate === null || rawExchangeRate === ''
      ? null
      : Number(rawExchangeRate);
    if (exchangeRate !== null && (!Number.isFinite(exchangeRate) || exchangeRate <= 0)) {
      throw new BadRequestException('invalid exchange rate');
    }

    const customerName = String(body?.name || body?.customerName || '').trim();
    const customerPhone = normalizeCustomerContact(body?.phone || body?.customerPhone);
    if (!customerName || !customerPhone) throw new BadRequestException('Indica el nombre y el número o usuario de WhatsApp del cliente');
    const photoUrl = clientPhotoUrl(body?.clientPhotoUrl);
    const productImageUrl = primaryImage(staged.images);
    const customerKindRaw = String(body?.customerKind || '').trim();
    const customerKind = ['tranquilo', 'medio', 'regateador'].includes(customerKindRaw) ? customerKindRaw : 'tranquilo';
    const salePlaceTypeRaw = String(body?.salePlaceType || '').trim();
    const salePlaceType = ['almacen', 'otro'].includes(salePlaceTypeRaw) ? salePlaceTypeRaw : null;
    const saleLocation = salePlaceType === 'otro' ? (normalizeSaleLocation(body?.saleLocation) || null) : null;
    if (salePlaceType === 'almacen' && staged.owner_user_id != null) throw new BadRequestException('Las tiendas no tienen almacén: escribe el lugar donde vendiste');
    // Toda validación va antes de cualquier escritura: un 400/409 no deja la unidad a medio vender.
    const deliveryCost = saleDeliveryCost(body?.deliveryCost);
    const accesoriosStock = this.accesoriosStockSelection(staged, body);
    if (accessoryUnit) {
      if (Number(staged.stock || 0) < quantity) {
        throw new BadRequestException(`Stock insuficiente: quedan ${Math.max(0, Number(staged.stock || 0))} unidades`);
      }
    } else if (stagedStatus === 'sold' || Number(staged.stock || 0) <= 0) {
      await this.ensureSoldRecordsTable();
      const activeSales = await this.productRepo.manager.query(
        `SELECT id FROM sold_records WHERE LOWER(COALESCE(sku, '')) = LOWER($1) LIMIT 1`,
        [staged.sku || ''],
      );
      if (activeSales.length) throw new BadRequestException('Este producto ya tiene una venta activa');
      staged.status = 'draft';
      staged.stock = 1;
    }
    let nextStock = Math.max(0, Number(staged.stock || 0) - quantity);

    await this.ensureSoldRecordsTable();
    await this.ensurePossibleClientsTable();
    await ensureReservationsTable(this.productRepo.manager);
    let createdSale: any = null;
    await this.productRepo.manager.transaction(async (mgr) => {
      if (accessoryUnit) {
        // Descuento atómico: dos ventas simultáneas no pueden vender más de lo que hay.
        const result = await mgr.query(
          `UPDATE staged_products SET stock = stock - $2, status = CASE WHEN stock - $2 <= 0 THEN 'sold' ELSE status END
           WHERE id = $1 AND stock >= $2 RETURNING stock`,
          [id, quantity],
        );
        const updated = Array.isArray(result?.[0]) ? result[0] : result;
        if (!Array.isArray(updated) || !updated.length) throw new BadRequestException('Stock insuficiente para esta venta');
        nextStock = Number(updated[0].stock);
        // La fila de products del accesorio (si existe) sigue a su ficha de inventario.
        await mgr.query(`UPDATE products SET stock = $2 WHERE sku = $1`, [staged.sku, nextStock]);
      } else {
        await mgr.update(
          StagedProduct,
          { id },
          { stock: nextStock, status: nextStock <= 0 ? ('sold' as any) : staged.status },
        );
      }
      const saleRows = await mgr.query(
        `INSERT INTO sold_records (product_id, sku, product_title, sale_price, exchange_rate, sold_at, customer_name, customer_phone, customer_kind, sale_place_type, sale_location, owner_user_id, client_photo_url, product_image_url, accesorios_stock_ids, accesorios_stock_revision, quantity, cost_amount, delivery_cost)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19) RETURNING *`,
        [staged.source_id, staged.sku || '', staged.title || staged.sku || 'Producto', price, exchangeRate, soldAt, customerName, customerPhone, customerKind, salePlaceType, saleLocation, staged.owner_user_id, photoUrl, productImageUrl, accesoriosStock.ids === null ? null : JSON.stringify(accesoriosStock.ids), accesoriosStock.revision, quantity, saleCostAmount(staged, quantity), deliveryCost],
      );
      createdSale = saleRows[0];
      // El cliente pagó: la reserva activa de la unidad queda cerrada como pagada.
      if (!accessoryUnit) await closeReservationOnSale(mgr, id, createdSale?.id, customerPhone);
      await mgr.query(
        `INSERT INTO possible_clients (
          source_request_id, cart_id, request_type, product_id, product_title, product_color, product_price,
          customer_name, customer_phone, location_scope, location_value, status, customer_kind,
          sale_place_type, sale_location, purchased_at, owner_user_id, sale_id, client_photo_url, product_image_url
        ) VALUES (NULL,$1,'manual-inventory-sale',$2,$3,$4,$5,$6,$7,'-','-','purchased',$8,$9,$10,$11,$12,$13,$14,$15)`,
        [
          `manual-inventory-${id}-${Date.now()}`,
          staged.source_id,
          staged.title || staged.sku || 'Producto',
          staged.color || null,
          price,
          customerName,
          customerPhone,
          customerKind,
          salePlaceType,
          saleLocation,
          soldAt,
          staged.owner_user_id,
          createdSale.id,
          photoUrl,
          productImageUrl,
        ],
      );
    });
    const sync = createdSale
      ? await this.salesSync.enqueueAndDispatch('sale.created', createdSale)
      : { ok: false, status: 'failed' };
    return { ok: true, remainingStock: nextStock, sync };
  }

  @Post('staged/:id/publish')
  async publish(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const staff = this.requireStaff(authHeader);
    const staged = await this.stagedRepo.findOne({ where: { id } });
    if (!staged) throw new BadRequestException('not found');
    this.assertStagedAccess(staff, staged);
    // Reserva vigente: no se publica. Reserva atrasada: se libera al publicar (al final, si todo sale bien).
    const reservedIds = [id, ...(Array.isArray(body?.mergeStagedIds) ? body.mergeStagedIds.map((value: unknown) => String(value || '').trim()) : [])];
    const reservationBlock = await reservationPublishBlock(this.productRepo.manager, reservedIds);
    if (reservationBlock) throw new BadRequestException(reservationBlock);
    const saleType = String(staged.sale_type || '').toUpperCase();
    await this.ensureCartAvailable();
    const versionConfig = await this.loadProductVersionConfig();
    const validation = validateProductBeforePublish(staged, undefined, versionConfig);
    if (!validation.ok) throw new BadRequestException(validation.errors.join('; '));

    const salePrice = Number(staged.price ?? 0);
    const notes = parseNotes(staged.notes);
    let finalPrice = staged.final_price ? Number(staged.final_price) : null;
    if (saleType === 'PROMOCION') {
      const d = Number(staged.discount || 0);
      const computed = promotionFinalPrice(salePrice, d, promotionDiscountMode(notes));
      finalPrice = isFinite(computed) ? computed : null;
    }
    if (saleType === 'PREVENTA' || saleType === 'VENTA_SIMPLE') finalPrice = null;
    if (saleType === 'OFERTA') finalPrice = null;

    let publishTitle = String(staged.title || validation.autoTitle || '').trim();
    if (staged.category !== 'accesorios' && saleType === 'PREVENTA' && publishTitle && !/^preventa\s+/i.test(publishTitle)) {
      publishTitle = `Preventa ${publishTitle}`.trim();
    }
    if (publishTitle !== staged.title) {
      await this.stagedRepo.update({ id }, { title: publishTitle });
    }
    const effectiveVariantGroup = publishTitle;
    if (String(staged.variant_group || '').trim() !== effectiveVariantGroup) {
      await this.stagedRepo.update({ id }, { variant_group: effectiveVariantGroup });
    }
    const requestedSlug = String(body?.slug || '').trim();
    const baseSlug = slugify(requestedSlug || publishTitle);
    // 1) Asegurar que el producto principal tenga el precio final elegido
    await this.productRepo.upsert(
      {
        sku: staged.sku,
        title: publishTitle,
        price: String(salePrice ?? '0'),
        sale_type: asSaleType(saleType),
        discount: staged.discount || null,
        final_price: finalPrice !== null ? String(finalPrice) : null,
        min_offer_price: staged.min_offer_price || null,
        product_condition: asProductCondition(staged.product_condition || null),
        iphone_model: asIphoneModel(staged.iphone_model || null),
        iphone_number: staged.iphone_number ?? null,
        storage_gb: staged.storage_gb ?? null,
        battery_cycles: staged.battery_cycles ?? null,
        battery_health: staged.battery_health ?? null,
        color: staged.color ?? null,
        includes: asIncludesKind(staged.includes || null),
        includes_extra: staged.includes_extra || null,
        keyboard_layout: asKeyboardLayout(staged.keyboard_layout || null),
        presentation: asPresentation(staged.presentation || null),
        variant_group: effectiveVariantGroup || null,
        status: 'listed' as any,
        stock: Number(staged.stock ?? 1),
      },
      { conflictPaths: ['sku'] },
    );
    const product = await this.productRepo.findOne({ where: { sku: staged.sku } });
    // 1.1) Resolver slug único (si ya existe para otro producto)
    let slug = baseSlug || 'producto';
    let tries = 1;
    while (true) {
      const existing = await this.publicRepo.findOne({ where: { slug } });
      if (!existing || existing.product_id === (product?.id || staged.source_id)) break;
      tries += 1;
      slug = `${baseSlug}-${tries}`;
      if (tries > 100) throw new BadRequestException('slug already in use');
    }
    // 2) Publicar apuntando al ID real del producto. En una transacción que bloquea las unidades
    // y sus reservas: una reserva hecha a la vez no puede quedar activa sobre la unidad publicada.
    const pub = await this.inPublishClaim(reservedIds, async (tx) => {
      const result = await tx.publicRepo.upsert(
        {
          product_id: product?.id || staged.source_id,
          slug,
          is_published: true,
          category: staged.category || null,
          tags: staged.tags || null,
          images: staged.images || [],
        },
        { conflictPaths: ['product_id'] },
      );
      // Marcar staged como publicado para ocultarlo del inventario
      await tx.stagedRepo.update({ id }, { status: 'published' as any, title: publishTitle, variant_group: effectiveVariantGroup || null });
      return result;
    });
    const mergeIds = staged.category !== 'accesorios' && Array.isArray(body?.mergeStagedIds)
      ? body.mergeStagedIds.map((value: unknown) => String(value || '').trim()).filter(Boolean).filter((value: string) => value !== id)
      : [];
    const mainSkuKey = String(staged.sku || '').trim().toLowerCase();
    const mergeSkus = staged.category !== 'accesorios' && Array.isArray(body?.mergeStagedSkus)
      ? body.mergeStagedSkus
          .map((value: unknown) => String(value || '').trim())
          .filter(Boolean)
          .filter((value: string) => value.toLowerCase() !== mainSkuKey)
      : [];
    const mergeSkuKeys = Array.from(new Set(mergeSkus.map((sku: string) => sku.toLowerCase())));
    const mergeRowsBySku = mergeSkuKeys.length
      ? await this.stagedRepo
          .createQueryBuilder('staged')
          .where('LOWER(staged.sku) IN (:...skus)', { skus: mergeSkuKeys })
          .getMany()
      : [];
    const foundSkuKeys = new Set(mergeRowsBySku.map((row) => String(row.sku || '').trim().toLowerCase()));
    const missingSkus = mergeSkus.filter((sku: string) => !foundSkuKeys.has(sku.toLowerCase()));
    if (missingSkus.length) throw new BadRequestException(`sku not found: ${missingSkus.join(', ')}`);
    const allMergeIds = Array.from(new Set([
      ...mergeIds,
      ...mergeRowsBySku.map((row) => row.id),
    ].filter((value) => value && value !== id)));
    const mergeRowsById = mergeIds.length ? await this.stagedRepo.findBy({ id: In(mergeIds) }) : [];
    const allMergeRows = Array.from(
      new Map([...mergeRowsById, ...mergeRowsBySku].map((row) => [row.id, row])).values(),
    ).filter((row) => row.id !== id);
    if (allMergeRows.length) {
      const linkedSkus = allMergeRows.map((row) => String(row.sku || '').trim()).filter(Boolean);
      const mainNotes = parseNotes(staged.notes);
      await this.stagedRepo.update(
        { id },
        {
          notes: stringifyNotes({
            ...(mainNotes || {}),
            linkedSkus,
            linkedSkuGroup: {
              mainSku: staged.sku,
              skus: linkedSkus,
            },
          }),
        },
      );
      for (const row of allMergeRows) {
        const rowNotes = parseNotes(row.notes);
        await this.stagedRepo.update(
          { id: row.id },
          {
            notes: stringifyNotes({
              ...(rowNotes || {}),
              linkedMainSku: staged.sku,
              linkedMainTitle: publishTitle,
              linkedSkuGroup: {
                mainSku: staged.sku,
              },
            }),
          },
        );
      }
    }
    if (allMergeIds.length) {
      await this.stagedRepo.update(
        { id: In(allMergeIds) },
        {
          status: 'published' as any,
          title: publishTitle,
          price: String(salePrice ?? '0'),
          sale_type: saleType,
          discount: staged.discount || null,
          final_price: finalPrice !== null ? String(finalPrice) : null,
          min_offer_price: staged.min_offer_price || null,
        },
      );
    }
    return { ok: true, result: pub.identifiers?.[0], warnings: validation.warnings };
  }

  @Get('catalog-repairs')
  async listCatalogRepairs(@Headers('authorization') authHeader: string) {
    this.requireAdmin(authHeader);
    const [publicRows, products, stagedRows] = await Promise.all([
      this.publicRepo.find({ where: { is_published: true as any }, order: { updated_at: 'DESC' as any }, take: 2000 }),
      this.productRepo.find({ take: 5000 }),
      this.stagedRepo.find({ order: { updated_at: 'DESC' as any }, take: 5000 }),
    ]);
    const productById = new Map(products.map((product) => [product.id, product] as const));
    const stagedBySku = new Map<string, StagedProduct[]>();
    for (const staged of stagedRows) {
      if (String(staged.status || '').toLowerCase() === 'sold') continue;
      const key = normalizeRepairSku(staged.sku);
      if (key) stagedBySku.set(key, [...(stagedBySku.get(key) || []), staged]);
    }
    const publishedSkuCounts = new Map<string, number>();
    for (const pub of publicRows) {
      const product = productById.get(pub.product_id);
      if (String(product?.status || '').toLowerCase() === 'sold') continue;
      const key = normalizeRepairSku(product?.sku);
      if (key) publishedSkuCounts.set(key, (publishedSkuCounts.get(key) || 0) + 1);
    }

    const items = publicRows.flatMap((pub) => {
      const product = productById.get(pub.product_id) || null;
      // Un producto vendido/no disponible es un estado comercial válido y se
      // conserva como historial; no debe aparecer como una reparación.
      if (String(product?.status || '').toLowerCase() === 'sold') return [];
      const skuKey = normalizeRepairSku(product?.sku);
      const stagedMatches = skuKey ? (stagedBySku.get(skuKey) || []) : [];
      const issues: Array<{ code: string; label: string; severity: 'warning' | 'critical' }> = [];
      if (!product) {
        issues.push({ code: 'missing-product', label: 'La publicación no tiene un producto asociado', severity: 'critical' });
      } else {
        if (!String(product.sku || '').trim()) issues.push({ code: 'missing-sku', label: 'El producto no tiene SKU', severity: 'critical' });
        if (!String(product.title || '').trim()) issues.push({ code: 'missing-title', label: 'El producto no tiene título', severity: 'critical' });
        if (!Number.isFinite(Number(product.price)) || Number(product.price) <= 0) {
          issues.push({ code: 'invalid-price', label: 'El precio publicado es inválido', severity: 'critical' });
        }
        if (String(product.status || '').toLowerCase() === 'hidden') {
          issues.push({ code: 'invalid-status', label: 'Está oculto pero continúa publicado', severity: 'critical' });
        }
        if ((publishedSkuCounts.get(skuKey) || 0) > 1) {
          issues.push({ code: 'duplicate-product', label: `Hay ${publishedSkuCounts.get(skuKey)} publicaciones con el mismo SKU`, severity: 'critical' });
        }
        if (!stagedMatches.length) {
          issues.push({ code: 'missing-staged', label: 'No existe respaldo de este producto en Inventario', severity: 'critical' });
        } else {
          if (stagedMatches.length > 1) {
            issues.push({ code: 'duplicate-staged', label: `Hay ${stagedMatches.length} registros de Inventario con el mismo SKU`, severity: 'warning' });
          }
          if (!stagedMatches.some((staged) => String(staged.status || '').toLowerCase() === 'published')) {
            issues.push({ code: 'status-mismatch', label: 'La publicación y el estado de Inventario están desincronizados', severity: 'warning' });
          }
          if (stagedMatches.some((staged) => {
            const notes = parseNotes(staged.notes);
            return normalizeRepairSku(notes?.linkedMainSku) === normalizeRepairSku(staged.sku);
          })) {
            issues.push({ code: 'circular-link', label: 'El producto tiene una referencia redundante hacia sí mismo', severity: 'warning' });
          }
        }
      }
      if (!String(pub.category || '').trim()) {
        issues.push({ code: 'missing-category', label: 'La publicación no tiene categoría', severity: 'warning' });
      }
      if (!issues.length) return [];
      return [{
        publicId: pub.id,
        productId: pub.product_id,
        title: product?.title || pub.seo_title || pub.slug || 'Producto sin título',
        sku: product?.sku || '',
        slug: pub.slug,
        category: pub.category || '',
        price: Number(product?.price || 0),
        issues,
        severity: issues.some((issue) => issue.severity === 'critical') ? 'critical' : 'warning',
        updatedAt: pub.updated_at,
      }];
    });
    return { items, total: items.length };
  }

  @Post('catalog-repairs/:publicId/return-to-inventory')
  async returnCatalogRepairToInventory(
    @Headers('authorization') authHeader: string,
    @Param('publicId') publicId: string,
  ) {
    this.requireAdmin(authHeader);
    const pub = await this.publicRepo.findOne({ where: { id: publicId } });
    if (!pub) throw new BadRequestException('publication not found');
    const product = await this.productRepo.findOne({ where: { id: pub.product_id } });
    const allStaged = await this.stagedRepo.find({ take: 5000 });
    const skuKey = normalizeRepairSku(product?.sku);
    const rawSkuKey = String(product?.sku || '').trim().toLowerCase();
    const exactMatches = product
      ? allStaged.filter((staged) => String(staged.sku || '').trim().toLowerCase() === rawSkuKey)
      : [];
    let stagedMatches = product
      ? (exactMatches.length ? exactMatches : allStaged.filter((staged) => normalizeRepairSku(staged.sku) === skuKey))
      : allStaged.filter((staged) => staged.source_id === pub.product_id);
    if (product && stagedMatches.length) {
      const linkedSkuKeys = new Set<string>();
      for (const staged of stagedMatches) {
        const notes = parseNotes(staged.notes);
        const linkedSkus = Array.isArray(notes?.linkedSkus) ? notes.linkedSkus : [];
        linkedSkus.forEach((sku: unknown) => {
          const key = String(sku || '').trim().toLowerCase();
          if (key) linkedSkuKeys.add(key);
        });
      }
      const linkedMatches = allStaged.filter((staged) => {
        const rowSku = String(staged.sku || '').trim().toLowerCase();
        const linkedMainSku = String(parseNotes(staged.notes)?.linkedMainSku || '').trim().toLowerCase();
        return linkedSkuKeys.has(rowSku) || linkedMainSku === rawSkuKey;
      });
      stagedMatches = Array.from(new Map([...stagedMatches, ...linkedMatches].map((staged) => [staged.id, staged])).values());
    }

    if (!stagedMatches.length) {
      const sourceAlreadyUsed = await this.stagedRepo.findOne({ where: { source_id: pub.product_id } });
      const recovered = this.stagedRepo.create({
        source_id: sourceAlreadyUsed ? randomUUID() : pub.product_id,
        sku: product?.sku || `REC-${pub.product_id.slice(0, 8).toUpperCase()}`,
        title: product?.title || pub.seo_title || pub.slug || 'Producto recuperado',
        price: String(product?.price || 0),
        stock: Math.max(0, Number(product?.stock || 0)),
        status: 'draft' as any,
        category: pub.category || null,
        tags: pub.tags || null,
        images: pub.images || [],
        notes: stringifyNotes({ recoveredFromPublication: pub.id, recoveryReason: 'catalog-repair' }),
        sale_type: product?.sale_type || 'VENTA_SIMPLE',
        product_condition: product?.product_condition || null,
        iphone_model: product?.iphone_model || null,
        iphone_number: product?.iphone_number ?? null,
        storage_gb: product?.storage_gb ?? null,
        battery_cycles: product?.battery_cycles ?? null,
        battery_health: product?.battery_health ?? null,
        color: product?.color || null,
        includes: product?.includes || null,
        includes_extra: product?.includes_extra || null,
        keyboard_layout: product?.keyboard_layout || null,
        presentation: product?.presentation || null,
        variant_group: product?.variant_group || null,
        discount: product?.discount || null,
        final_price: product?.final_price || null,
        min_offer_price: product?.min_offer_price || null,
      });
      stagedMatches = [await this.stagedRepo.save(recovered)];
    } else {
      await this.stagedRepo.update({ id: In(stagedMatches.map((staged) => staged.id)) }, { status: 'draft' as any });
    }

    await this.publicRepo.update({ id: pub.id }, { is_published: false });
    if (product) await this.productRepo.update({ id: product.id }, { status: 'draft' as any });
    return { ok: true, inventoryIds: stagedMatches.map((staged) => staged.id) };
  }

  @Get('catalog')
  async listAdminCatalog(@Headers('authorization') authHeader: string): Promise<{ items: any[] }> {
    const staff = this.requireStaff(authHeader);
    const visibleOwnerUserId = this.ownerUserIdForStaff(staff);
    const publishedRows = await this.publicRepo.find({
      where: { is_published: true as any },
      order: { sort_order: 'ASC' as any, created_at: 'DESC' as any },
      take: 500,
    });
    const publishedRank = new Map(publishedRows.map((pub, index) => [pub.product_id, index] as const));
    const productIds = publishedRows.map((pub) => pub.product_id);
    const products = productIds.length ? await this.productRepo.findBy({ id: In(productIds) }) : [];
    const skus = products.map((p) => p.sku).filter(Boolean);
    const pubs = publishedRows;
    await this.ensureSoldRecordsTable();
    // Consultas independientes entre sí: en paralelo para no sumar latencias.
    const [stagedRowsRaw, linkedRowsSourceUnscoped, soldSkuRows] = await Promise.all([
      skus.length ? this.stagedRepo.findBy({ sku: In(skus) }) : Promise.resolve([] as StagedProduct[]),
      skus.length
        ? this.stagedRepo.find({
            where: { status: 'published' as any },
            order: { updated_at: 'DESC' as any },
            take: 1000,
          })
        : Promise.resolve([] as StagedProduct[]),
      this.productRepo.manager.query(
        `SELECT DISTINCT LOWER(COALESCE(sku, '')) AS sku FROM sold_records WHERE COALESCE(sku, '') <> ''`,
      ),
    ]);
    const stagedRows = stagedRowsRaw.filter((row) => this.ownerUserIdForRecord(row) === visibleOwnerUserId);
    const stagedOwnerBySku = new Map(stagedRowsRaw.map((row) => [row.sku, this.ownerUserIdForRecord(row)] as const));
    const linkedRowsSourceRaw = linkedRowsSourceUnscoped.filter((row) => this.ownerUserIdForRecord(row) === visibleOwnerUserId);
    const soldSkuKeys = new Set(soldSkuRows.map((row: any) => String(row?.sku || '').trim().toLowerCase()).filter(Boolean));
    // Ocultar unidades históricamente vendidas aunque un estado antiguo haya
    // quedado incorrectamente como "published" en staged_products.
    const linkedRowsSource = linkedRowsSourceRaw.filter(
      (row) => (row.category === 'accesorios' && Number(row.stock) > 0) || !soldSkuKeys.has(String(row.sku || '').trim().toLowerCase()),
    );
    // Una unidad marcada como published en inventario debe conservar activa su
    // publicación. Esto repara separaciones antiguas que limpiaron el vínculo
    // correctamente pero dejaron catalog_public apagado.
    // Antes se hacían 2 consultas secuenciales por fila (N+1); con cientos de
    // usados publicados eso sumaba varios segundos en cada carga del panel.
    const independentSkus = Array.from(new Set(
      linkedRowsSource
        .filter((stagedRow) => {
          const rowNotes = parseNotes(stagedRow.notes);
          return stagedRow.category !== 'accesorios' && !isSealedCondition(stagedRow.product_condition || rowNotes?.productCondition || rowNotes?.estado);
        })
        .map((stagedRow) => String(stagedRow.sku || '').trim())
        .filter(Boolean),
    ));
    const standaloneProducts = independentSkus.length
      ? (await this.productRepo.findBy({ sku: In(independentSkus) })).filter((product) => product.status !== 'sold')
      : [];
    const hiddenStandalonePublics = standaloneProducts.length
      ? await this.publicRepo.findBy({ product_id: In(standaloneProducts.map((product) => product.id)), is_published: false as any })
      : [];
    if (hiddenStandalonePublics.length) {
      await this.publicRepo.update({ id: In(hiddenStandalonePublics.map((pub) => pub.id)) }, { is_published: true });
      return this.listAdminCatalog(authHeader);
    }
    // Reparar grupos antiguos de usados/open box/arreglados que fueron creados
    // como "SKU adicionales". Cada equipo necesita su propio product/public
    // para poder editarse, verse, venderse y despublicarse por separado.
    const legacyIndependentRows = linkedRowsSource.filter((row) => {
      const rowNotes = parseNotes(row.notes);
      const condition = row.product_condition || rowNotes?.productCondition || rowNotes?.estado;
      return row.category !== 'accesorios' && Boolean(String(rowNotes?.linkedMainSku || '').trim()) && !isSealedCondition(condition);
    });
    if (legacyIndependentRows.length) {
      for (const linked of legacyIndependentRows) {
        const linkedNotes = parseNotes(linked.notes);
        const mainSku = String(linkedNotes?.linkedMainSku || '').trim();
        const linkedSku = String(linked.sku || '').trim();
        await this.productRepo.upsert(
          {
            sku: linkedSku,
            title: linked.title,
            price: String(linked.price || '0'),
            sale_type: asSaleType(String(linked.sale_type || 'VENTA_SIMPLE').toUpperCase()),
            discount: linked.discount || null,
            final_price: linked.final_price || null,
            min_offer_price: linked.min_offer_price || null,
            product_condition: asProductCondition(linked.product_condition || null),
            iphone_model: asIphoneModel(linked.iphone_model || null),
            iphone_number: linked.iphone_number ?? null,
            storage_gb: linked.storage_gb ?? null,
            battery_cycles: linked.battery_cycles ?? null,
            battery_health: linked.battery_health ?? null,
            color: linked.color || null,
            includes: asIncludesKind(linked.includes || null),
            includes_extra: linked.includes_extra || null,
            keyboard_layout: asKeyboardLayout(linked.keyboard_layout || null),
            presentation: asPresentation(linked.presentation || null),
            variant_group: linked.variant_group || linked.title || null,
            status: 'listed' as any,
            stock: 1,
          },
          { conflictPaths: ['sku'] },
        );
        const linkedProduct = await this.productRepo.findOne({ where: { sku: linkedSku } });
        if (linkedProduct) {
          const existingPublic = await this.publicRepo.findOne({ where: { product_id: linkedProduct.id } });
          let slug = existingPublic?.slug || slugify(`${linked.title}-${linkedSku}`) || `producto-${linkedProduct.id}`;
          let attempt = 1;
          while (true) {
            const slugOwner = await this.publicRepo.findOne({ where: { slug } });
            if (!slugOwner || slugOwner.product_id === linkedProduct.id) break;
            attempt += 1;
            slug = `${slugify(`${linked.title}-${linkedSku}`)}-${attempt}`;
          }
          await this.publicRepo.upsert(
            {
              product_id: linkedProduct.id,
              slug,
              is_published: true,
              category: linked.category || null,
              tags: linked.tags || null,
              images: linked.images || [],
            },
            { conflictPaths: ['product_id'] },
          );
        }
        await this.stagedRepo.update(
          { id: linked.id },
          { status: 'published' as any, stock: 1, notes: stringifyNotes(withoutStockLinks(linkedNotes)) },
        );
        if (mainSku) {
          const mainStaged = await this.stagedRepo.findOne({ where: { sku: mainSku } });
          if (mainStaged) {
            const mainNotes = parseNotes(mainStaged.notes);
            const remainingSkus = (Array.isArray(mainNotes?.linkedSkus) ? mainNotes.linkedSkus : [])
              .map((value: unknown) => String(value || '').trim())
              .filter((sku: string) => sku && sku.toLowerCase() !== linkedSku.toLowerCase());
            const nextNotes = remainingSkus.length
              ? {
                  ...mainNotes,
                  linkedSkus: remainingSkus,
                  linkedSkuGroup: { ...(mainNotes?.linkedSkuGroup || {}), mainSku, skus: remainingSkus },
                }
              : withoutStockLinks(mainNotes);
            await this.stagedRepo.update({ id: mainStaged.id }, { stock: 1, notes: stringifyNotes(nextNotes) });
          }
          await this.productRepo.update({ sku: mainSku }, { stock: 1 });
        }
      }
      return this.listAdminCatalog(authHeader);
    }
    const skuSet = new Set(skus);
    const linkedRows = linkedRowsSource.filter((row) => {
      const linkedNotes = parseNotes(row.notes);
      return skuSet.has(String(linkedNotes?.linkedMainSku || '').trim());
    });
    const publishedStagedWithoutProduct = linkedRowsSource.filter((row) => !skuSet.has(String(row.sku || '').trim()));
    const pubByProduct = new Map(pubs.map((p) => [p.product_id, p] as const));
    const stagedBySku = new Map(stagedRows.map((s) => [s.sku, s] as const));
    const productBySku = new Map(products.map((product) => [String(product.sku || '').trim().toLowerCase(), product] as const));
    const linkedByMainSku = new Map<string, StagedProduct[]>();
    for (const linked of linkedRows) {
      const linkedNotes = parseNotes(linked.notes);
      const mainSku = String(linkedNotes?.linkedMainSku || '').trim();
      if (!mainSku) continue;
      linkedByMainSku.set(mainSku, [...(linkedByMainSku.get(mainSku) || []), linked]);
    }
    const allRelevantStagedRows = [...stagedRows, ...linkedRowsSource];
    // A published merge may retain an old linkedMainSku after that SKU later
    // becomes the main row. Trust linkedSkuGroup.mainSku when it points to the
    // row itself, otherwise circular links can hide every member of the group.
    const protectedMainSkuKeys = new Set<string>();
    for (const stagedRow of allRelevantStagedRows) {
      const rowNotes = parseNotes(stagedRow.notes);
      const rowSkuKey = String(stagedRow.sku || '').trim().toLowerCase();
      const declaredMainKey = String(rowNotes?.linkedSkuGroup?.mainSku || '').trim().toLowerCase();
      if (rowSkuKey && declaredMainKey === rowSkuKey) protectedMainSkuKeys.add(rowSkuKey);
    }
    const childSkuKeys = new Set<string>();
    for (const stagedRow of allRelevantStagedRows) {
      const rowNotes = parseNotes(stagedRow.notes);
      const rowSkuKey = String(stagedRow.sku || '').trim().toLowerCase();
      if (rowNotes?.linkedMainSku && rowSkuKey && !protectedMainSkuKeys.has(rowSkuKey)) childSkuKeys.add(rowSkuKey);
      const linkedSkus = Array.isArray(rowNotes?.linkedSkus) ? rowNotes.linkedSkus : [];
      linkedSkus.forEach((sku: unknown) => {
        const key = String(sku || '').trim().toLowerCase();
        if (key && !protectedMainSkuKeys.has(key)) childSkuKeys.add(key);
      });
    }
    const normalizeTitle = (value: unknown) => String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
    const fallbackLinkedByTitle = new Map<string, StagedProduct[]>();
    for (const linked of publishedStagedWithoutProduct) {
      const linkedNotes = parseNotes(linked.notes);
      if (linkedNotes?.linkedMainSku) continue;
      const key = normalizeTitle(linked.title);
      if (!key) continue;
      fallbackLinkedByTitle.set(key, [...(fallbackLinkedByTitle.get(key) || []), linked]);
    }

    const items = products
      .filter((product) => product.status !== 'sold')
      .filter((product) => {
        const hasStagedOwner = stagedOwnerBySku.has(product.sku);
        return hasStagedOwner ? stagedOwnerBySku.get(product.sku) === visibleOwnerUserId : visibleOwnerUserId === null;
      })
      .filter((product) => !childSkuKeys.has(String(product.sku || '').trim().toLowerCase()))
      .filter((product) => {
        const pub = pubByProduct.get(product.id);
        const staged = stagedBySku.get(product.sku);
        return Boolean(pub?.is_published) || (!pub && String(staged?.status || '').toLowerCase() === 'published');
      })
      .map((product) => {
        const pub = pubByProduct.get(product.id);
        const staged = stagedBySku.get(product.sku) || null;
        const linkedExplicit = linkedByMainSku.get(product.sku) || [];
        const linkedFallback = linkedExplicit.length ? [] : (fallbackLinkedByTitle.get(normalizeTitle(product.title)) || []);
        return {
          id: pub?.id || product.id,
          product_id: product.id,
          slug: pub?.slug || null,
          is_published: Boolean(pub?.is_published),
          category: pub?.category || staged?.category || null,
          created_at: pub?.created_at || product.created_at,
          updated_at: pub?.updated_at || product.updated_at,
          images: pub?.images || staged?.images || [],
          product,
          staged,
          mainUnitSold: staged?.category !== 'accesorios' && soldSkuKeys.has(String(product.sku || '').trim().toLowerCase()),
          // Solo los equipos sellados representan unidades intercambiables de
          // un mismo stock. Usados/Open Box/Arreglados conservan los datos de
          // cada equipo aunque se agrupen por modelo en la administración.
          linkedStaged: [...linkedExplicit, ...linkedFallback].map((linked) => {
            const linkedNotes = parseNotes(linked.notes);
            const linkedCondition = linked.product_condition || linkedNotes?.productCondition || linkedNotes?.estado;
            const sharedSealedStock = isSealedCondition(product.product_condition) && isSealedCondition(linkedCondition);
            const linkedProduct = productBySku.get(String(linked.sku || '').trim().toLowerCase()) || null;
            const linkedPublic = linkedProduct ? pubByProduct.get(linkedProduct.id) || null : null;
            const identity = { catalogProduct: linkedProduct, catalogPublic: linkedPublic };
            if (!sharedSealedStock) return { ...linked, ...identity };
            return {
              ...linked,
              ...identity,
              price: product.price,
              sale_type: product.sale_type,
              discount: product.discount,
              final_price: product.final_price,
              min_offer_price: product.min_offer_price,
            };
          }),
        };
      })
      .sort((a, b) => (publishedRank.get(a.product_id) ?? 999999) - (publishedRank.get(b.product_id) ?? 999999));

    return {
      items: items.map((item) => ({
        ...item,
        staged: costsFor(staff, item.staged),
        linkedStaged: item.linkedStaged.map((linked) => costsFor(staff, linked)),
      })),
    };
  }

  private ensureCatalogSettingsTable() {
    return runOnce('admin:catalog_settings', async () => {
      await this.productRepo.manager.query(`
        CREATE TABLE IF NOT EXISTS catalog_settings (
          key text PRIMARY KEY,
          value jsonb NOT NULL DEFAULT '{}'::jsonb,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
    });
  }

  private async loadProductVersionConfig(): Promise<ProductVersionConfig> {
    await this.ensureCatalogSettingsTable();
    const rows = await this.productRepo.manager.query(
      `SELECT value FROM catalog_settings WHERE key = $1 LIMIT 1`,
      [PRODUCT_VERSION_CONFIG_KEY],
    );
    const value = rows?.[0]?.value;
    return value && typeof value === 'object' ? value : {};
  }

  @Get('product-versions')
  async getProductVersions(@Headers('authorization') authHeader: string) {
    this.requireAdmin(authHeader);
    return { ok: true, config: await this.loadProductVersionConfig() };
  }

  @Post('product-versions')
  async saveProductVersions(@Headers('authorization') authHeader: string, @Body() body: any) {
    this.requireAdmin(authHeader);
    const config = body?.config && typeof body.config === 'object' ? body.config : {};
    await this.ensureCatalogSettingsTable();
    const rows = await this.productRepo.manager.query(
      `
        INSERT INTO catalog_settings (key, value, created_at, updated_at)
        VALUES ($1, $2::jsonb, now(), now())
        ON CONFLICT (key)
        DO UPDATE SET value = EXCLUDED.value, updated_at = now()
        RETURNING value
      `,
      [PRODUCT_VERSION_CONFIG_KEY, JSON.stringify(config)],
    );
    return { ok: true, config: rows?.[0]?.value || config };
  }

  @Post('recalculate-inventory-metadata')
  async recalculateInventoryMetadata(@Headers('authorization') authHeader: string) {
    this.requireAdmin(authHeader);
    await this.ensureSoldRecordsTable();

    const stagedRows = await this.stagedRepo.find({ where: { status: 'listed' as any } });
    const skus = stagedRows.map((row) => row.sku).filter(Boolean);
    const [products, publicRows, soldRows] = await Promise.all([
      skus.length ? this.productRepo.findBy({ sku: In(skus) }) : [],
      this.publicRepo.find(),
      this.productRepo.manager.query(
        `SELECT DISTINCT LOWER(COALESCE(sku, '')) AS sku FROM sold_records WHERE COALESCE(sku, '') <> ''`,
      ),
    ]);
    const productBySku = new Map(products.map((product) => [String(product.sku).toLowerCase(), product] as const));
    const publicProductIds = new Set(publicRows.map((row) => row.product_id));
    const soldSkus = new Set(soldRows.map((row: any) => String(row?.sku || '').trim().toLowerCase()).filter(Boolean));

    let enviados = 0;
    let omitidosProtegidos = 0;
    const errores: Array<{ id: string; error: string }> = [];
    for (const staged of stagedRows) {
      try {
        const skuKey = String(staged.sku || '').trim().toLowerCase();
        const product = productBySku.get(skuKey) || null;
        const notes = parseNotes(staged.notes);
        const merged = Boolean(
          String(notes?.linkedMainSku || '').trim()
          || (Array.isArray(notes?.linkedSkus) && notes.linkedSkus.length)
          || String(notes?.linkedSkuGroup?.mainSku || '').trim(),
        );
        const protectedRecord = Boolean(
          merged
          || soldSkus.has(skuKey)
          || (product && publicProductIds.has(product.id))
          || publicProductIds.has(staged.source_id)
          || (product && String(product.status || '').toLowerCase() !== 'listed'),
        );
        if (protectedRecord) {
          omitidosProtegidos += 1;
          continue;
        }

        const specs = notes?.specs || notes || {};
        const detail = specs?.detalle || specs?.detail || {};
        const firstValue = (...values: any[]) => values.find((value) => value !== undefined && value !== null && String(value).trim() !== '');
        const condition = String(firstValue(staged.product_condition, notes?.productCondition, notes?.estado, specs?.estado) || '').trim();
        const category = String(firstValue(staged.category, notes?.category, specs?.tipo) || '').trim().toLowerCase();
        const isNew = /^nuevo$/i.test(condition);
        const warrantyObject = firstValue(notes?.warranty, notes?.garantiaDetalle, specs?.warranty, specs?.garantiaDetalle) || {};
        const warrantyEnabled = isNew || Boolean(firstValue(notes?.warrantyEnabled, notes?.garantiaActiva, specs?.warrantyEnabled, specs?.garantiaActiva, warrantyObject?.enabled, warrantyObject?.activa));
        const warrantyType = warrantyEnabled
          ? (isNew ? 'Garantía limitada de Apple' : firstValue(notes?.warrantyType, notes?.garantiaTipo, specs?.warrantyType, specs?.garantiaTipo, warrantyObject?.type, warrantyObject?.tipo, 'Garantía limitada de Apple'))
          : null;
        const warrantyDate = warrantyEnabled
          ? (isNew ? '1 año de garantía' : firstValue(notes?.warrantyDate, notes?.garantiaFecha, specs?.warrantyDate, specs?.garantiaFecha, warrantyObject?.date, warrantyObject?.fecha, warrantyObject?.hasta, typeof notes?.garantia === 'string' ? notes.garantia : null))
          : null;

        const currentIncludes = String(firstValue(staged.includes, notes?.includes, specs?.includes, detail?.includes, detail?.incluye) || '').trim();
        const includes = (() => {
          if (!isNew) return currentIncludes || null;
          if (/watch/i.test(category)) {
            const cable = /cable\s*(?:fake|gen[eé]rico)/i.test(currentIncludes) ? 'Cable fake' : 'Cable';
            const strap = /correa\s*(?:fake|gen[eé]rica)/i.test(currentIncludes) ? 'Correa fake' : 'Correa';
            return `Caja + ${cable} + ${strap}`;
          }
          if (/macmini/i.test(category)) return 'Caja + Cable';
          if (/macbook|ipad|iphone/i.test(category)) return 'Caja + Cubo + Cable';
          return currentIncludes || 'Caja sola';
        })();

        const numericPrices = [staged.price, staged.min_offer_price, product?.price, product?.min_offer_price, notes?.precioLista, notes?.minOfferPrice]
          .map(Number)
          .filter((value) => Number.isFinite(value) && value > 0);
        const highestPrice = numericPrices.length ? Math.max(...numericPrices) : 0;
        const price = highestPrice > 0
          ? (Math.round(highestPrice * 100) % 100 === 99 ? highestPrice : Number((Math.ceil(highestPrice) - 0.01).toFixed(2)))
          : 0;

        const updatedNotes = {
          ...notes,
          precioLista: price,
          minOfferPrice: null,
          saleType: 'VENTA_SIMPLE',
          includes,
          warrantyEnabled,
          warrantyType,
          warrantyDate,
          garantiaActiva: warrantyEnabled,
          garantiaTipo: warrantyType,
          garantiaFecha: warrantyDate,
          garantia: warrantyDate,
        };
        staged.price = String(price);
        staged.sale_type = 'VENTA_SIMPLE';
        staged.min_offer_price = null;
        staged.includes = includes;
        staged.notes = stringifyNotes(updatedNotes);
        await this.stagedRepo.save(staged);

        if (product) {
          product.price = String(price);
          product.sale_type = asSaleType('VENTA_SIMPLE');
          product.min_offer_price = null;
          product.includes = asIncludesKind(includes);
          await this.productRepo.save(product);
        }
        enviados += 1;
      } catch (error: any) {
        errores.push({ id: staged.id, error: String(error?.message || error) });
      }
    }

    return {
      ok: true,
      total: stagedRows.length,
      enviados,
      marcados: enviados + omitidosProtegidos,
      omitidosProtegidos,
      errores,
      source: 'catalog_database',
    };
  }

  @Post('staged/bulk')
  async bulk(@Headers('authorization') authHeader: string, @Body() body: any) {
    this.requireAdmin(authHeader);
    const { ids, action } = body || {};
    if (!Array.isArray(ids) || !action) throw new BadRequestException('invalid body');
    if (action === 'unpublish') {
      await this.publicRepo.update(ids.map((id: string) => ({ product_id: id })), { is_published: false });
    }
    if (action === 'publish') {
      await this.ensureCartAvailable();
      const items = await this.stagedRepo.findByIds(ids);
      const reservationBlock = await reservationPublishBlock(this.productRepo.manager, items.map((s) => s.id));
      if (reservationBlock) throw new BadRequestException(reservationBlock);
      const versionConfig = await this.loadProductVersionConfig();
      for (const s of items) {
        const saleType = String(s.sale_type || '').toUpperCase();
        const validation = validateProductBeforePublish(s, undefined, versionConfig);
        if (!validation.ok) throw new BadRequestException(validation.errors.join('; '));

        const salePrice = Number(s.price ?? 0);
        const notes = parseNotes(s.notes);
        let finalPrice: number | null = s.final_price ? Number(s.final_price) : null;
        if (saleType === 'PROMOCION') {
          const d = Number(s.discount || 0);
          const computed = promotionFinalPrice(salePrice, d, promotionDiscountMode(notes));
          finalPrice = isFinite(computed) ? computed : null;
        }
        if (saleType === 'PREVENTA' || saleType === 'VENTA_SIMPLE' || saleType === 'OFERTA') finalPrice = null;

        let publishTitle = String(s.title || validation.autoTitle || '').trim();
        if (saleType === 'PREVENTA' && publishTitle && !/^preventa\s+/i.test(publishTitle)) {
          publishTitle = `Preventa ${publishTitle}`.trim();
        }
        await this.productRepo.upsert(
          {
            sku: s.sku,
            title: publishTitle,
            price: String(salePrice ?? '0'),
            sale_type: asSaleType(saleType),
            discount: s.discount || null,
            final_price: finalPrice !== null ? String(finalPrice) : null,
            min_offer_price: s.min_offer_price || null,
            product_condition: asProductCondition(s.product_condition || null),
            iphone_model: asIphoneModel(s.iphone_model || null),
            iphone_number: s.iphone_number ?? null,
            storage_gb: s.storage_gb ?? null,
            battery_cycles: s.battery_cycles ?? null,
            battery_health: s.battery_health ?? null,
            color: s.color ?? null,
            includes: asIncludesKind(s.includes || null),
            includes_extra: s.includes_extra || null,
            keyboard_layout: asKeyboardLayout(s.keyboard_layout || null),
            presentation: asPresentation(s.presentation || null),
            variant_group: s.variant_group || null,
            status: 'listed' as any,
            stock: Number(s.stock ?? 1),
          },
          { conflictPaths: ['sku'] },
        );
        const product = await this.productRepo.findOne({ where: { sku: s.sku } });
        const baseSlug = slugify(publishTitle);
        // Resolver slug único por cada item
        let slug = baseSlug || 'producto';
        let tries = 1;
        while (true) {
          const existing = await this.publicRepo.findOne({ where: { slug } });
          if (!existing || existing.product_id === (product?.id || s.source_id)) break;
          tries += 1;
          slug = `${baseSlug}-${tries}`;
          if (tries > 100) throw new BadRequestException('slug already in use');
        }
        await this.inPublishClaim([s.id], async (tx) => {
          await tx.publicRepo.upsert(
            { product_id: product?.id || s.source_id, slug, is_published: true, category: s.category || null, tags: s.tags || null, images: s.images || [] },
            { conflictPaths: ['product_id'] },
          );
          await tx.stagedRepo.update({ id: s.id }, { status: 'published' as any, title: publishTitle });
        });
      }
    }
    return { ok: true };
  }

  /**
   * Cambia (o quita) la promoción de un producto publicado sin pasar por el
   * formulario completo. El precio final se calcula aquí, no en el navegador.
   * body: { discount, mode: 'percent' | 'amount' } o { remove: true }
   */
  @Post('public/:productId/promotion')
  async updatePromotion(@Headers('authorization') authHeader: string, @Param('productId') productId: string, @Body() body: any) {
    const staff = this.requireStaff(authHeader);
    if (!/^[0-9a-f-]{36}$/i.test(String(productId))) throw new BadRequestException('Producto no válido');
    const product = await this.productRepo.findOne({ where: { id: productId } });
    if (!product) throw new BadRequestException('Producto no encontrado');
    const stagedRows = await this.stagedRepo.find({ where: { sku: product.sku }, order: { updated_at: 'DESC' as any } });
    const mainStaged = stagedRows[0] || null;
    // Un vendedor independiente solo edita lo suyo; Macsomenos, lo de Macsomenos.
    this.assertOwnedRecord(staff, mainStaged || { owner_user_id: null });

    const basePrice = Number(product.price || 0);
    if (!(basePrice > 0)) throw new BadRequestException('El producto no tiene precio base');
    const remove = body?.remove === true;
    const mode = String(body?.mode || 'percent') === 'amount' ? 'amount' : 'percent';
    const discount = Number(body?.discount);
    if (!remove) {
      if (!Number.isFinite(discount) || discount <= 0) throw new BadRequestException('Indica un descuento mayor que 0');
      if (mode === 'percent' && discount >= 100) throw new BadRequestException('El porcentaje debe ser menor que 100');
      if (mode === 'amount' && discount >= basePrice) throw new BadRequestException('El descuento debe ser menor que el precio base');
    }
    const finalPrice = remove ? null : promotionFinalPrice(basePrice, discount, mode);
    const patch = remove
      ? { sale_type: asSaleType('VENTA_SIMPLE'), discount: null, final_price: null }
      : { sale_type: asSaleType('PROMOCION'), discount: discount.toFixed(2), final_price: String(finalPrice) };

    // Filas de inventario afectadas: la principal y las unidades agrupadas bajo su SKU.
    // Antes se leían TODAS las filas publicadas en cada guardado. Con un SKU simple se prefiltra en la
    // base de datos por las notas que lo mencionan; el filtro exacto por linkedMainSku sigue aquí.
    const simpleSku = /^[A-Za-z0-9.-]+$/.test(String(product.sku || ''));
    const groupRows = (await this.stagedRepo.find({
      where: simpleSku
        ? { status: 'published' as any, notes: ILike(`%${product.sku}%`) }
        : { status: 'published' as any },
    }))
      .filter((row) => String(parseNotes(row.notes)?.linkedMainSku || '') === product.sku);
    const affected = [...stagedRows, ...groupRows];
    // Fecha en que el producto entró en promoción (para ordenar el modal de promociones).
    // Cambiar solo el descuento de una promoción vigente conserva la fecha original.
    const mainNotes = parseNotes(mainStaged?.notes) || {};
    const alreadyPromo = String(product.sale_type || '').toUpperCase() === 'PROMOCION';
    // Promociones anteriores a este campo: su última actualización es la mejor aproximación.
    const previousSince = mainNotes.promotionSince || (product.updated_at ? new Date(product.updated_at).toISOString() : null);
    const promotionSince = remove ? null : (alreadyPromo && previousSince) || new Date().toISOString();

    await this.productRepo.manager.transaction(async (mgr) => {
      await mgr.update(CatalogProduct, { id: product.id }, patch);
      for (const row of affected) {
        const notes = parseNotes(row.notes) || {};
        const nextNotes = remove
          ? { ...notes, saleType: 'VENTA_SIMPLE', discount: null, discountMode: null, finalPrice: null, promotionSince: null }
          : { ...notes, saleType: 'PROMOCION', discount, discountMode: mode, finalPrice, promotionSince };
        await mgr.update(StagedProduct, { id: row.id }, { ...patch, sale_type: patch.sale_type as any, notes: stringifyNotes(nextNotes) });
      }
    });
    return {
      ok: true,
      productId: product.id,
      basePrice,
      saleType: remove ? 'VENTA_SIMPLE' : 'PROMOCION',
      discount: remove ? null : discount,
      mode: remove ? null : mode,
      finalPrice,
      finalPriceWithIgv: finalPrice === null ? null : +(finalPrice * 1.18).toFixed(2),
      promotionSince,
    };
  }

  @Post('public/:productId/unpublish')
  async unpublishOne(@Headers('authorization') authHeader: string, @Param('productId') productId: string, @Body() body?: any) {
    const staff = this.requireStaff(authHeader);
    if (sellerKind(staff) !== 'admin') {
      // Un vendedor solo despublica productos publicados de su ámbito, y si no puede hacerlo directamente lo solicita.
      const scope = { strict: true, ownerUserId: this.ownerUserIdForStaff(staff) };
      const { prod, staged } = await this.unpublishTarget(productId, scope);
      if (!canDeleteDirectly(staff)) {
        return this.requestDeletion(staff, { action: 'unpublish', productId, stagedId: null, sku: prod.sku, title: prod.title || staged.title || prod.sku || 'Producto', reason: body?.reason });
      }
      return this.performUnpublish(productId, scope);
    }
    return this.performUnpublish(productId);
  }

  /**
   * strict: exige que el producto exista, sea del dueño indicado, siga publicado y no esté reservado
   * (vendedores y aprobaciones de solicitudes: el estado pudo cambiar desde que se pidió).
   */
  private async unpublishTarget(productId: string | null | undefined, opts: { strict?: boolean; ownerUserId?: number | null } = {}) {
    const prod = productId ? await this.productRepo.findOne({ where: { id: productId } }) : null;
    const staged = prod?.sku ? await this.stagedRepo.findOne({ where: { sku: prod.sku } }) : null;
    if (opts.strict) {
      if (!prod || !staged) throw new BadRequestException('El producto ya no existe.');
      if (this.ownerUserIdForRecord(staged) !== (opts.ownerUserId ?? null)) throw new ForbiddenException();
      if (String(staged.status || '').toLowerCase() !== 'published') throw new BadRequestException('El producto ya no está publicado (pudo venderse, reservarse o retirarse).');
      const reservedMessage = await activeReservationMessage(this.productRepo.manager, staged.id);
      if (reservedMessage) throw new BadRequestException(reservedMessage);
    }
    return { prod: prod as CatalogProduct, staged: staged as StagedProduct };
  }

  private async performUnpublish(productId: string, opts: { strict?: boolean; ownerUserId?: number | null } = {}) {
    const { prod, staged } = await this.unpublishTarget(productId, opts);
    const write = async (publicRepo: Repository<CatalogPublic>, stagedRepo: Repository<StagedProduct>) => {
      // 1) Despublicar en tabla pública
      await publicRepo.update({ product_id: productId }, { is_published: false });
      // 2) La ficha vuelve a borrador solo si sigue publicada: una vendida, reservada u oculta no revive.
      if (prod && staged) await stagedRepo.update({ id: staged.id, status: 'published' as any }, { status: 'draft' as any });
    };
    const manager: any = this.stagedRepo.manager;
    if (opts.strict && staged && typeof manager?.transaction === 'function') {
      // Se revalida con la ficha bloqueada: una venta o reserva simultánea espera o gana, nunca se pisa.
      await manager.transaction(async (mgr: EntityManager) => {
        await this.lockStagedForChange(mgr, staged.id, 'unpublish');
        await write(mgr.getRepository(CatalogPublic), mgr.getRepository(StagedProduct));
      });
      return { ok: true };
    }
    await write(this.publicRepo, this.stagedRepo);
    return { ok: true };
  }

  /**
   * Bloquea la ficha (FOR UPDATE) y vuelve a comprobar su estado dentro de la transacción:
   * para despublicar debe seguir publicada; para borrar, no publicada. En ambos casos, sin reserva activa.
   */
  private async lockStagedForChange(mgr: EntityManager, stagedId: string, action: 'unpublish' | 'delete') {
    const rows = await mgr.query(`SELECT status FROM staged_products WHERE id = $1 FOR UPDATE`, [stagedId]);
    const row = (Array.isArray(rows?.[0]) ? rows[0] : rows)?.[0];
    if (!row) throw new BadRequestException('El producto ya no existe.');
    const status = String(row.status || '').toLowerCase();
    if (action === 'unpublish' && status !== 'published') throw new BadRequestException('El producto ya no está publicado (pudo venderse, reservarse o retirarse).');
    if (action === 'delete' && status === 'published') throw new BadRequestException('cannot delete published staged');
    const reservedMessage = await activeReservationMessage(mgr, stagedId);
    if (reservedMessage) throw new BadRequestException(reservedMessage);
  }

  @Post('public/:productId/replace-preventa')
  async replacePreventa(
    @Headers('authorization') authHeader: string,
    @Param('productId') productId: string,
    @Body() body: any,
  ) {
    const staff = this.requireStaff(authHeader);
    await this.ensureCartAvailable();

    const replacementStagedId = String(body?.stagedId || body?.replacementStagedId || '').trim();
    if (!replacementStagedId) throw new BadRequestException('replacement staged required');

    const currentProduct = await this.productRepo.findOne({ where: { id: productId } });
    if (!currentProduct) throw new BadRequestException('product not found');
    const currentPublic = await this.publicRepo.findOne({ where: { product_id: productId } });
    if (!currentPublic || !currentPublic.is_published) throw new BadRequestException('published product not found');

    const currentStaged = currentProduct.sku
      ? await this.stagedRepo.findOne({ where: { sku: currentProduct.sku } })
      : null;
    if (sellerKind(staff) !== 'admin') {
      if (!currentStaged) throw new BadRequestException('product not found');
      this.assertStagedAccess(staff, currentStaged);
    }
    const currentSaleType = String(currentStaged?.sale_type || currentProduct.sale_type || '').toUpperCase();
    if (currentSaleType !== 'PREVENTA') throw new BadRequestException('product is not preventa');

    const replacement = await this.stagedRepo.findOne({ where: { id: replacementStagedId } });
    if (!replacement) throw new BadRequestException('replacement not found');
    if (sellerKind(staff) !== 'admin') this.assertStagedAccess(staff, replacement);
    // La unidad que entra debe ser del mismo dueño que la preventa que sustituye.
    if (currentStaged && this.ownerUserIdForRecord(replacement) !== this.ownerUserIdForRecord(currentStaged)) {
      throw new BadRequestException('La unidad de reemplazo es de otro inventario');
    }
    if (String(replacement.id) === String(currentStaged?.id || '')) {
      throw new BadRequestException('replacement must be different');
    }
    if (['published', 'sold'].includes(String(replacement.status || '').toLowerCase())) {
      throw new BadRequestException('replacement is not available');
    }
    const replacementReserved = await reservationPublishBlock(this.productRepo.manager, [replacement.id]);
    if (replacementReserved) throw new BadRequestException(replacementReserved);

    const currentNotesForMerge = parseNotes(currentStaged?.notes);
    const replacementNotesForMerge = parseNotes(replacement.notes);
    const firstFilled = (...values: unknown[]) => {
      for (const value of values) {
        if (value !== undefined && value !== null && String(value).trim() !== '') return value;
      }
      return null;
    };
    const firstValidProductCondition = (...values: unknown[]) => {
      for (const value of values) {
        const raw = String(value ?? '').trim();
        if (PRODUCT_CONDITIONS.has(raw)) return raw;
      }
      return '';
    };
    const mergedBatteryCycles = firstFilled(
      replacement.battery_cycles,
      currentStaged?.battery_cycles,
      replacementNotesForMerge?.batteryCycles,
      currentNotesForMerge?.batteryCycles,
      replacementNotesForMerge?.bateria?.ciclos,
      currentNotesForMerge?.bateria?.ciclos,
    );
    const mergedBatteryHealth = firstFilled(
      replacement.battery_health,
      currentStaged?.battery_health,
      replacementNotesForMerge?.batteryHealth,
      currentNotesForMerge?.batteryHealth,
      replacementNotesForMerge?.bateria?.salud,
      currentNotesForMerge?.bateria?.salud,
    );
    const mergedIncludes = firstFilled(replacement.includes, currentStaged?.includes, replacementNotesForMerge?.includes, currentNotesForMerge?.includes);
    let mergedProductCondition = firstValidProductCondition(
      replacement.product_condition,
      currentStaged?.product_condition,
      replacementNotesForMerge?.productCondition,
      currentNotesForMerge?.productCondition,
      replacementNotesForMerge?.estado,
      currentNotesForMerge?.estado,
      replacementNotesForMerge?.specs?.estado,
      currentNotesForMerge?.specs?.estado,
    ) || 'Nuevo';
    if (mergedProductCondition !== 'Nuevo' && (!mergedBatteryHealth || !mergedIncludes)) {
      mergedProductCondition = 'Nuevo';
    }
    const mergedDetail = {
      ...(currentNotesForMerge?.specs?.detalle || {}),
      ...(currentNotesForMerge?.detalle || {}),
      ...(replacementNotesForMerge?.specs?.detalle || {}),
      ...(replacementNotesForMerge?.detalle || {}),
    };
    const mergedSpecs = {
      ...(currentNotesForMerge?.specs || {}),
      ...(replacementNotesForMerge?.specs || {}),
      detalle: mergedDetail,
    };
    const mergedNotes = {
      ...(currentNotesForMerge || {}),
      ...(replacementNotesForMerge || {}),
      specs: {
        ...mergedSpecs,
        estado: mergedProductCondition,
      },
      detalle: mergedDetail,
      productCondition: mergedProductCondition,
      estado: mergedProductCondition,
      batteryCycles: mergedBatteryCycles,
      batteryHealth: mergedBatteryHealth,
      bateria: { ...(currentNotesForMerge?.bateria || {}), ...(replacementNotesForMerge?.bateria || {}), ciclos: mergedBatteryCycles, salud: mergedBatteryHealth },
      includes: mergedIncludes,
      saleType: null,
      preventaDateFrom: null,
      preventaDateTo: null,
      preventa: null,
      replacedPreventaProductId: productId,
      replacedPreventaSku: currentProduct.sku,
    };
    const mergedImages = (Array.isArray(replacement.images) && replacement.images.length)
      ? replacement.images
      : ((Array.isArray(currentPublic.images) && currentPublic.images.length)
        ? currentPublic.images
        : (Array.isArray(currentStaged?.images) ? currentStaged.images : []));
    const replacementSaleTypeRaw = String(replacement.sale_type || '').toUpperCase();
    const replacementSaleType = SALE_TYPES.has(replacementSaleTypeRaw) && replacementSaleTypeRaw !== 'PREVENTA'
      ? replacementSaleTypeRaw
      : 'VENTA_SIMPLE';
    const replacementTitle = String(firstFilled(replacement.title, currentProduct.title, currentStaged?.title) || '')
      .replace(/^preventa\s+/i, '')
      .trim();
    const stagedForValidation = {
      ...replacement,
      category: firstFilled(replacement.category, currentStaged?.category) as any,
      title: replacementTitle || replacement.title,
      sale_type: replacementSaleType,
      product_condition: mergedProductCondition as any,
      iphone_model: firstFilled(replacement.iphone_model, currentStaged?.iphone_model, replacementNotesForMerge?.iphoneModel, currentNotesForMerge?.iphoneModel) as any,
      iphone_number: firstFilled(replacement.iphone_number, currentStaged?.iphone_number, replacementNotesForMerge?.iphoneNumber, currentNotesForMerge?.iphoneNumber) as any,
      storage_gb: firstFilled(replacement.storage_gb, currentStaged?.storage_gb, replacementNotesForMerge?.storageGb, currentNotesForMerge?.storageGb, replacementNotesForMerge?.storage, currentNotesForMerge?.storage) as any,
      battery_cycles: mergedBatteryCycles as any,
      battery_health: mergedBatteryHealth as any,
      color: firstFilled(replacement.color, currentStaged?.color, replacementNotesForMerge?.color, currentNotesForMerge?.color) as any,
      includes: mergedIncludes as any,
      includes_extra: firstFilled(replacement.includes_extra, currentStaged?.includes_extra, replacementNotesForMerge?.includesExtra, currentNotesForMerge?.includesExtra) as any,
      keyboard_layout: firstFilled(replacement.keyboard_layout, currentStaged?.keyboard_layout) as any,
      presentation: firstFilled(replacement.presentation, currentStaged?.presentation) as any,
      variant_group: firstFilled(replacement.variant_group, currentStaged?.variant_group, replacementNotesForMerge?.variantGroup, currentNotesForMerge?.variantGroup) as any,
      images: mergedImages,
      notes: stringifyNotes(mergedNotes),
    } as StagedProduct;
    const versionConfig = await this.loadProductVersionConfig();
    const validation = validateProductBeforePublish(stagedForValidation, undefined, versionConfig);
    if (!validation.ok) throw new BadRequestException(validation.errors.join('; '));

    const salePrice = Number(firstFilled(currentProduct.price, currentStaged?.price, replacement.price, 0) ?? 0);
    const notes = parseNotes(stagedForValidation.notes);
    let finalPrice = replacement.final_price ? Number(replacement.final_price) : null;
    if (replacementSaleType === 'PROMOCION') {
      const d = Number(replacement.discount || 0);
      const computed = promotionFinalPrice(salePrice, d, promotionDiscountMode(notes));
      finalPrice = isFinite(computed) ? computed : null;
    }
    if (replacementSaleType === 'VENTA_SIMPLE' || replacementSaleType === 'OFERTA') finalPrice = null;

    await this.productRepo.upsert(
      {
        sku: replacement.sku,
        title: replacementTitle || replacement.title,
        price: String(salePrice ?? '0'),
        sale_type: asSaleType(replacementSaleType),
        discount: replacementSaleType === 'PROMOCION' ? replacement.discount || null : null,
        final_price: finalPrice !== null ? String(finalPrice) : null,
        min_offer_price: replacementSaleType === 'OFERTA' ? replacement.min_offer_price || null : null,
        product_condition: asProductCondition(stagedForValidation.product_condition || null),
        iphone_model: asIphoneModel(stagedForValidation.iphone_model || null),
        iphone_number: stagedForValidation.iphone_number ?? null,
        storage_gb: stagedForValidation.storage_gb ?? null,
        battery_cycles: stagedForValidation.battery_cycles ?? null,
        battery_health: stagedForValidation.battery_health ?? null,
        color: stagedForValidation.color ?? null,
        includes: asIncludesKind(stagedForValidation.includes || null),
        includes_extra: stagedForValidation.includes_extra || null,
        keyboard_layout: asKeyboardLayout(stagedForValidation.keyboard_layout || null),
        presentation: asPresentation(stagedForValidation.presentation || null),
        variant_group: stagedForValidation.variant_group || null,
        status: 'listed' as any,
        stock: Number(stagedForValidation.stock ?? 1),
      },
      { conflictPaths: ['sku'] },
    );
    const replacementProduct = await this.productRepo.findOne({ where: { sku: replacement.sku } });
    if (!replacementProduct) throw new BadRequestException('replacement product not created');

    const requestedSlug = String(body?.slug || '').trim();
    const baseSlug = slugify(requestedSlug || replacementTitle || replacement.title);
    let slug = baseSlug || 'producto';
    let tries = 1;
    while (true) {
      const existing = await this.publicRepo.findOne({ where: { slug } });
      if (!existing || existing.id === currentPublic.id || existing.product_id === replacementProduct.id) break;
      tries += 1;
      slug = `${baseSlug}-${tries}`;
      if (tries > 100) throw new BadRequestException('slug already in use');
    }

    const existingReplacementPublic = await this.publicRepo.findOne({ where: { product_id: replacementProduct.id } });
    if (existingReplacementPublic && existingReplacementPublic.id !== currentPublic.id) {
      await this.publicRepo.delete({ id: existingReplacementPublic.id });
    }
    // Reclama la unidad de reemplazo frente a reservas (y libera una atrasada) en la misma transacción que la publica.
    await this.inPublishClaim([replacement.id], async (tx) => {
      await tx.query(
        `
        UPDATE catalog_public
        SET product_id = $1,
            slug = $2,
            is_published = true,
            category = $3,
            tags = $4,
            images = $5::jsonb,
            created_at = now(),
            updated_at = now()
        WHERE id = $6
        `,
        [
          replacementProduct.id,
          slug,
          stagedForValidation.category || currentPublic.category || null,
          replacement.tags || currentStaged?.tags || null,
          JSON.stringify(mergedImages || []),
          currentPublic.id,
        ],
      );

      await tx.stagedRepo.update(
        { id: replacement.id },
        {
          status: 'published' as any,
          title: replacementTitle || replacement.title,
          price: String(salePrice ?? '0'),
          sale_type: replacementSaleType,
          category: stagedForValidation.category || replacement.category || null,
          images: mergedImages,
          product_condition: stagedForValidation.product_condition || null,
          iphone_model: stagedForValidation.iphone_model || null,
          iphone_number: stagedForValidation.iphone_number ?? null,
          storage_gb: stagedForValidation.storage_gb ?? null,
          battery_cycles: stagedForValidation.battery_cycles ?? null,
          battery_health: stagedForValidation.battery_health ?? null,
          color: stagedForValidation.color || null,
          includes: stagedForValidation.includes || null,
          includes_extra: stagedForValidation.includes_extra || null,
          keyboard_layout: stagedForValidation.keyboard_layout || null,
          presentation: stagedForValidation.presentation || null,
          variant_group: stagedForValidation.variant_group || null,
          notes: stagedForValidation.notes,
        },
      );
    });
    await this.productRepo.update({ id: currentProduct.id }, { status: 'hidden' as any, stock: 0 });
    if (currentStaged) {
      await this.stagedRepo.delete({ id: currentStaged.id });
    }

    return { ok: true, productId: replacementProduct.id, slug };
  }

  @Post('public/:productId/sold')
  async markSold(
    @Headers('authorization') authHeader: string,
    @Param('productId') productId: string,
    @Body() body?: any,
  ) {
    const staff = this.requireStaff(authHeader);
    const product = await this.productRepo.findOne({ where: { id: productId } });
    if (!product) throw new BadRequestException('product not found');
    // Marcar el producto como vendido (se acepta fecha en body pero no se persiste aún)
    let currentStock = Math.max(0, Number(product.stock || 0));
    let restoreProduct = false;
    let restoreLinkedId: string | null = null;
    const mainStaged = product.sku ? await this.stagedRepo.findOne({ where: { sku: product.sku } }) : null;
    // Antes de revelar stock o ventas: solo productos del ámbito de quien llama.
    if (mainStaged) this.assertStagedAccess(staff, mainStaged);
    else if (sellerKind(staff) !== 'admin') throw new BadRequestException('product not found');
    const isAccessoryStock = mainStaged?.category === 'accesorios';
    const quantity = saleQuantity(body?.cantidad, isAccessoryStock);
    if (isAccessoryStock && currentStock < quantity) {
      throw new BadRequestException(`Stock insuficiente: quedan ${currentStock} unidades`);
    }
    if (!isAccessoryStock && (product.status === 'sold' || currentStock <= 0)) {
      restoreProduct = true;
      await this.ensureSoldRecordsTable();
      const activeSales = await this.productRepo.manager.query(
        `SELECT id FROM sold_records
         WHERE product_id = $1 OR LOWER(COALESCE(sku, '')) = LOWER($2)
         LIMIT 1`,
        [productId, product.sku || ''],
      );
      if (activeSales.length) throw new BadRequestException('Este producto ya tiene una venta activa');
      currentStock = 1;
      product.status = 'listed' as any;
      product.stock = 1;
      // La escritura se aplica más abajo, tras validar la venta completa.
    }

    // Las unidades del grupo deben ser del mismo dueño que la ficha principal.
    const groupOwner = mainStaged ? this.ownerUserIdForRecord(mainStaged) : null;
    const mainNotes = parseNotes(mainStaged?.notes);
    const linkedSkusFromMain = Array.isArray(mainNotes?.linkedSkus)
      ? mainNotes.linkedSkus.map((value: unknown) => String(value || '').trim()).filter(Boolean)
      : [];
    const allPublishedStaged = await this.stagedRepo.find({
      where: { status: 'published' as any },
      order: { updated_at: 'DESC' as any },
      take: 1000,
    });
    const availableLinked = allPublishedStaged.filter((row) => {
      const rowSku = String(row.sku || '').trim();
      const rowNotes = parseNotes(row.notes);
      return rowSku !== product.sku && this.ownerUserIdForRecord(row) === groupOwner && (
        String(rowNotes?.linkedMainSku || '').trim() === product.sku ||
        linkedSkusFromMain.some((sku: string) => sku.toLowerCase() === rowSku.toLowerCase())
      );
    });
    const requestedStagedId = String(body?.stagedId || '').trim();
    let requestedLinked = requestedStagedId
      ? availableLinked.find((row) => String(row.id) === requestedStagedId)
      : null;
    if (requestedStagedId && !requestedLinked) {
      const candidate = await this.stagedRepo.findOne({ where: { id: requestedStagedId } });
      const candidateSku = String(candidate?.sku || '').trim();
      const candidateNotes = parseNotes(candidate?.notes);
      const normalizedCandidateTitle = String(candidate?.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const normalizedProductTitle = String(product.title || '').trim().toLowerCase().replace(/\s+/g, ' ');
      const belongsToGroup = Boolean(candidate && candidateSku) && (
        String(candidateNotes?.linkedMainSku || '').trim().toLowerCase() === String(product.sku || '').trim().toLowerCase() ||
        linkedSkusFromMain.some((sku: string) => sku.toLowerCase() === candidateSku.toLowerCase()) ||
        Boolean(normalizedCandidateTitle && normalizedCandidateTitle === normalizedProductTitle)
      );
      if (!candidate || !belongsToGroup || this.ownerUserIdForRecord(candidate) !== groupOwner) {
        throw new BadRequestException('La unidad seleccionada ya no pertenece a este grupo');
      }
      if (sellerKind(staff) !== 'admin') this.assertStagedAccess(staff, candidate);
      await this.ensureSoldRecordsTable();
      const candidateSales = await this.productRepo.manager.query(
        `SELECT id FROM sold_records WHERE LOWER(COALESCE(sku, '')) = LOWER($1) LIMIT 1`,
        [candidateSku],
      );
      if (candidateSales.length) {
        throw new BadRequestException('La unidad seleccionada ya tiene una venta activa');
      }
      candidate.status = 'published' as any;
      candidate.stock = Math.max(1, Number(candidate.stock || 0));
      restoreLinkedId = candidate.id;
      requestedLinked = candidate;
    }
    const independentUnits = !isAccessoryStock && !isSealedCondition(
      product.product_condition || mainStaged?.product_condition || mainNotes?.productCondition || mainNotes?.estado,
    );
    // En equipos usados/open box/arreglados, pulsar vender en la fila principal
    // vende exactamente ese SKU. Solo el stock sellado puede tomar cualquier
    // unidad enlazada de forma intercambiable.
    const soldLinked = requestedLinked || (!independentUnits ? availableLinked[0] : null) || null;
    const soldUnitSku = soldLinked?.sku || product.sku || '';
    // Toda validación va antes de cualquier escritura: un 400/409 no deja la unidad a medio vender.
    const deliveryCost = saleDeliveryCost(body?.deliveryCost);
    const accesoriosStock = this.accesoriosStockSelection(soldLinked || mainStaged, body);
    // Antes de escribir nada: las tiendas (vendedores externos) no venden «en almacén».
    if (String(body?.salePlaceType || '').trim() === 'almacen' && (soldLinked || mainStaged)?.owner_user_id != null) {
      throw new BadRequestException('Las tiendas no tienen almacén: escribe el lugar donde vendiste');
    }
    const soldAt = saleDateValue(body?.saleDate);
    if (!soldAt) throw new BadRequestException('invalid sale date');
    const explicitSalePrice = body?.salePrice;
    const parsedSalePrice =
      explicitSalePrice === undefined || explicitSalePrice === null || explicitSalePrice === ''
        ? Number.NaN
        : Number(explicitSalePrice);
    // En accesorios el importe es el total de la venta; sin importe explícito, precio unitario por cantidad.
    const fallbackPrice = Number(product?.price || 0) * quantity;
    const price = Number.isFinite(parsedSalePrice)
      ? parsedSalePrice
      : (Number.isFinite(fallbackPrice) ? fallbackPrice : 0);
    const rawExchangeRate = body?.exchangeRate;
    const exchangeRate = rawExchangeRate === undefined || rawExchangeRate === null || rawExchangeRate === ''
      ? null
      : Number(rawExchangeRate);
    if (exchangeRate !== null && (!Number.isFinite(exchangeRate) || exchangeRate <= 0)) {
      throw new BadRequestException('invalid exchange rate');
    }
    const customerName = String(body?.name || body?.customerName || '').trim();
    const customerPhone = normalizeCustomerContact(body?.phone || body?.customerPhone);
    if (!customerName || !customerPhone) throw new BadRequestException('Indica el nombre y el número o usuario de WhatsApp del cliente');
    if (restoreProduct) await this.productRepo.update({ id: productId }, { status: 'listed' as any, stock: 1 });
    if (requestedLinked && restoreLinkedId === requestedLinked.id) {
      await this.stagedRepo.update({ id: requestedLinked.id }, { status: 'published' as any, stock: requestedLinked.stock });
    }
    await this.ensureSoldRecordsTable();
    const existingSale = requestedStagedId && soldUnitSku
      ? await this.productRepo.manager.query(
          `SELECT id FROM sold_records WHERE LOWER(COALESCE(sku, '')) = LOWER($1) LIMIT 1`,
          [soldUnitSku],
        )
      : [];
    const alreadyRecorded = existingSale.length > 0;
    const nextStock = alreadyRecorded ? currentStock : Math.max(0, currentStock - (isAccessoryStock ? quantity : 1));
    await this.productRepo.update(
      { id: productId },
      {
        stock: nextStock,
        status: nextStock <= 0 ? ('sold' as any) : ('listed' as any),
      },
    );
    if (nextStock <= 0) {
      await this.publicRepo.update({ product_id: productId }, { is_published: false });
    }
    if (soldLinked) {
      await this.stagedRepo.update({ id: soldLinked.id }, { status: 'sold' as any, stock: 0 });
      await this.productRepo.update({ sku: soldLinked.sku }, { status: 'sold' as any, stock: 0 });
      const soldLinkedProduct = await this.productRepo.findOne({ where: { sku: soldLinked.sku } });
      if (soldLinkedProduct) {
        await this.publicRepo.update({ product_id: soldLinkedProduct.id }, { is_published: false });
      }
      if (mainStaged) {
        const updatedMainNotes = parseNotes(mainStaged.notes);
        const remainingLinkedSkus = (Array.isArray(updatedMainNotes?.linkedSkus) ? updatedMainNotes.linkedSkus : [])
          .map((value: unknown) => String(value || '').trim())
          .filter((sku: string) => sku && sku.toLowerCase() !== String(soldLinked.sku || '').trim().toLowerCase());
        await this.stagedRepo.update(
          { id: mainStaged.id },
          {
            notes: stringifyNotes({
              ...(updatedMainNotes || {}),
              linkedSkus: remainingLinkedSkus,
              linkedSkuGroup: {
                ...(updatedMainNotes?.linkedSkuGroup || {}),
                mainSku: product.sku,
                skus: remainingLinkedSkus,
              },
            }),
          },
        );
      }
    } else if (isAccessoryStock && mainStaged) {
      await this.stagedRepo.update({ id: mainStaged.id }, { stock: nextStock, status: (nextStock > 0 ? 'published' : 'sold') as any });
    } else if ((independentUnits || nextStock <= 0) && mainStaged) {
      await this.stagedRepo.update({ id: mainStaged.id }, { status: 'sold' as any, stock: 0 });
    }
    // La venta ya existía: solo se retira la unidad fantasma del grupo. No se
    // vuelve a descontar stock ni se crea un segundo registro de venta.
    if (alreadyRecorded) return { ok: true, reconciled: true };
    // Registrar venta en tabla auxiliar (auto-creación si no existe)
    const sku = soldUnitSku;
    const photoUrl = clientPhotoUrl(body?.clientPhotoUrl);
    const publicProduct = await this.publicRepo.findOne({ where: { product_id: productId } });
    const productImageUrl = primaryImage(soldLinked?.images) || primaryImage(publicProduct?.images) || primaryImage(mainStaged?.images);
    const customerKindRaw = String(body?.customerKind || '').trim();
    const customerKind = ['tranquilo', 'medio', 'regateador'].includes(customerKindRaw) ? customerKindRaw : 'tranquilo';
    const salePlaceTypeRaw = String(body?.salePlaceType || '').trim();
    const salePlaceType = ['almacen', 'otro'].includes(salePlaceTypeRaw) ? salePlaceTypeRaw : null;
    const saleLocation = salePlaceType === 'otro'
      ? (normalizeSaleLocation(body?.saleLocation) || null)
      : null;
    const mgr = this.productRepo.manager;
    const saleRows = await mgr.query(
      `INSERT INTO sold_records (product_id, sku, product_title, sale_price, exchange_rate, sold_at, customer_name, customer_phone, customer_kind, sale_place_type, sale_location, owner_user_id, client_photo_url, product_image_url, accesorios_stock_ids, accesorios_stock_revision, quantity, cost_amount, delivery_cost)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::jsonb,$16,$17,$18,$19) RETURNING *`,
      [productId, sku, product.title || sku || 'Producto', price, exchangeRate, soldAt, customerName, customerPhone, customerKind, salePlaceType, saleLocation, (soldLinked || mainStaged)?.owner_user_id ?? null, photoUrl, productImageUrl, accesoriosStock.ids === null ? null : JSON.stringify(accesoriosStock.ids), accesoriosStock.revision, quantity, saleCostAmount(soldLinked || mainStaged, quantity), deliveryCost],
    );
    const createdSale = saleRows[0];
    // La unidad vendida cierra su reserva activa (pagada si compró quien reservó; si no, liberada).
    const soldUnit = soldLinked || (!isAccessoryStock && (independentUnits || nextStock <= 0) ? mainStaged : null);
    if (soldUnit) await closeReservationOnSale(mgr, soldUnit.id, createdSale?.id, customerPhone);
    await this.ensurePossibleClientsTable();
    await mgr.query(
      `
      INSERT INTO possible_clients (
        source_request_id,
        cart_id,
        request_type,
        product_id,
        product_title,
        product_color,
        product_price,
        customer_name,
        customer_phone,
        location_scope,
        location_value,
        status,
        customer_kind,
        sale_place_type,
        sale_location,
        purchased_at,
        owner_user_id,
        sale_id,
        client_photo_url,
        product_image_url
      )
      VALUES (NULL,$1,'manual-sale',$2,$3,$4,$5,$6,$7,'-','-','purchased',$8,$9,$10,$11,$12,$13,$14,$15)
      `,
      [
        `manual-${productId}-${Date.now()}`,
        productId,
        product.title || sku || 'Producto',
        product.color || null,
        price,
        customerName,
        customerPhone,
        customerKind,
        salePlaceType || null,
        saleLocation || null,
        soldAt,
        (soldLinked || mainStaged)?.owner_user_id ?? null,
        createdSale.id,
        photoUrl,
        productImageUrl,
      ],
    );
    const sync = await this.salesSync.enqueueAndDispatch('sale.created', createdSale);
    return { ok: true, sync };
  }

  @Post('public/:productId/unsell')
  async unmarkSold(
    @Headers('authorization') authHeader: string,
    @Param('productId') productId: string,
    @Body() body?: any,
  ) {
    this.requireAdmin(authHeader);
    // Restaurar estado del producto a 'listed' para volver a catálogo
    // Eliminar registros de venta asociados
    const mgr = this.productRepo.manager;
    await this.ensureSoldRecordsTable();
    const saleId = String(body?.saleId || '').trim();
    const records = saleId
      ? await mgr.query(`SELECT * FROM sold_records WHERE id = $1 AND product_id = $2 LIMIT 1`, [saleId, productId])
      : await mgr.query(`SELECT * FROM sold_records WHERE product_id = $1 ORDER BY sold_at DESC, created_at DESC LIMIT 1`, [productId]);
    const record = records?.[0];
    if (!record) throw new BadRequestException('sale record not found');

    const soldSku = String(record.sku || '').trim();
    const product = await this.productRepo.findOne({ where: { id: productId } });
    const inventoryStaged = !product
      ? (
          await this.stagedRepo.findOne({ where: { source_id: productId } }) ||
          (soldSku
            ? await this.stagedRepo
                .createQueryBuilder('staged')
                .where('LOWER(staged.sku) = :sku', { sku: soldSku.toLowerCase() })
                .getOne()
            : null)
        )
      : null;
    if (!product && !inventoryStaged) throw new BadRequestException('sale source not found');
    const cancellationEventId = await this.salesSync.enqueue('sale.cancelled', record);
    const sync = await this.salesSync.dispatch(cancellationEventId);
    if (!sync.ok) {
      throw new BadRequestException(`No se pudo enviar la anulacion a Servicios: ${sync.error || sync.status}`);
    }
    // La venta anulada reabre la reserva que había cerrado: la unidad vuelve al inventario como reservada.
    const restoredReservation = await restoreReservationOfSale(mgr, record.id);
    if (restoredReservation) {
      // Una unidad reservada no vuelve al catálogo: queda en inventario (sin publicar) hasta que se venda o se anule la reserva.
      await this.stagedRepo.update({ id: restoredReservation.staged_id }, { status: 'draft' as any, stock: 1 });
      if (product) {
        await this.productRepo.update({ id: productId }, { status: 'listed' as any, stock: 1 });
        await this.publicRepo.update({ product_id: productId }, { is_published: false });
      }
      await this.ensurePossibleClientsTable();
      await mgr.query(`DELETE FROM possible_clients WHERE sale_id = $1`, [record.id]);
      await mgr.query(`DELETE FROM sold_records WHERE id = $1`, [record.id]);
      return { ok: true, source: 'inventory', reservationRestored: true, sync: { eventId: cancellationEventId, ...sync } };
    }

    if (!product && inventoryStaged) {
      const inventoryNotes = parseNotes(inventoryStaged.notes);
      const inventoryCondition =
        inventoryStaged.product_condition ||
        inventoryNotes?.productCondition ||
        inventoryNotes?.estado ||
        inventoryNotes?.specs?.estado;
      // Un accesorio suelto restituye la cantidad vendida; el resto, una unidad.
      const restoredStock = inventoryStaged.category === 'accesorios'
        ? Math.max(0, Number(inventoryStaged.stock || 0)) + Math.max(1, Number(record.quantity) || 1)
        : isSealedCondition(inventoryCondition)
          ? Math.max(1, Number(inventoryStaged.stock || 0) + 1)
          : 1;
      await this.stagedRepo.update(
        { id: inventoryStaged.id },
        {
          stock: restoredStock,
          status: 'draft' as any,
        },
      );
      await this.ensurePossibleClientsTable();
      await mgr.query(`DELETE FROM possible_clients WHERE sale_id = $1`, [record.id]);
      await mgr.query(`DELETE FROM sold_records WHERE id = $1`, [record.id]);
      return { ok: true, source: 'inventory', sync: { eventId: cancellationEventId, ...sync } };
    }
    if (!product) throw new BadRequestException('published product not found');

    const mainSku = String(product.sku || '').trim();
    const soldIsMain = soldSku.toLowerCase() === mainSku.toLowerCase();
    const soldStaged = soldSku
      ? await this.stagedRepo
          .createQueryBuilder('staged')
          .where('LOWER(staged.sku) = :sku', { sku: soldSku.toLowerCase() })
          .getOne()
      : null;
    const soldNotes = parseNotes(soldStaged?.notes);
    const productCondition =
      soldStaged?.product_condition ||
      product.product_condition ||
      soldNotes?.productCondition ||
      soldNotes?.estado ||
      soldNotes?.specs?.estado;
    const accessoryStock = soldStaged?.category === 'accesorios';
    const sealed = accessoryStock || isSealedCondition(productCondition);
    // Solo los sellados comparten una cantidad acumulada. Cada usado/open box
    // representa un equipo concreto y, al anular su venta, vuelve con stock 1.
    const restoredUnits = accessoryStock ? Math.max(1, Number(record.quantity) || 1) : 1;
    // El stock del accesorio vive en su ficha de inventario: la fila de products puede ir por detrás de ventas hechas desde el inventario.
    const baseStock = accessoryStock && soldStaged ? Number(soldStaged.stock || 0) : Number(product.stock || 0);
    const nextStock = sealed || soldIsMain ? Math.max(1, baseStock + restoredUnits) : 1;
    if (accessoryStock && soldStaged && soldIsMain && !(await this.publicRepo.findOne({ where: { product_id: productId } }))) {
      // Accesorio vendido desde el inventario sin haberse publicado nunca: se devuelven las unidades, sin publicarlo.
      await this.productRepo.update({ id: productId }, { stock: nextStock });
      await this.stagedRepo.update({ id: soldStaged.id }, { stock: nextStock, status: 'draft' as any });
      await this.ensurePossibleClientsTable();
      await mgr.query(`DELETE FROM possible_clients WHERE sale_id = $1`, [record.id]);
      await mgr.query(`DELETE FROM sold_records WHERE id = $1`, [record.id]);
      return { ok: true, sync: { eventId: cancellationEventId, ...sync } };
    }
    await this.productRepo.update({ id: productId }, { status: 'listed' as any, stock: nextStock });
    await this.publicRepo.update({ product_id: productId }, { is_published: true });

    const mainStaged = mainSku ? await this.stagedRepo.findOne({ where: { sku: mainSku } }) : null;
    if (mainStaged) {
      await this.stagedRepo.update(
        { id: mainStaged.id },
        { status: 'published' as any, ...(accessoryStock ? { stock: nextStock } : !sealed ? { stock: 1 } : {}) },
      );
    }

    if (!soldIsMain && soldSku) {
      const linkedStaged = soldStaged;
      if (linkedStaged) {
        const linkedNotes = parseNotes(linkedStaged.notes);
        await this.stagedRepo.update(
          { id: linkedStaged.id },
          {
            status: 'published' as any,
            stock: 1,
            notes: stringifyNotes(sealed
              ? {
                  ...(linkedNotes || {}),
                  linkedMainSku: mainSku,
                  linkedMainTitle: product.title,
                  linkedSkuGroup: {
                    ...(linkedNotes?.linkedSkuGroup || {}),
                    mainSku,
                  },
                }
              : withoutStockLinks(linkedNotes)),
          },
        );
      }
      await this.productRepo.update({ sku: soldSku }, { status: 'listed' as any, stock: 1 });
      const restoredProduct = await this.productRepo.findOne({ where: { sku: soldSku } });
      if (!sealed && restoredProduct) {
        await this.publicRepo.update({ product_id: restoredProduct.id }, { is_published: true });
      }
      if (mainStaged) {
        const mainNotes = parseNotes(mainStaged.notes);
        const currentSkus = Array.isArray(mainNotes?.linkedSkus)
          ? mainNotes.linkedSkus.map((value: unknown) => String(value || '').trim()).filter(Boolean)
          : [];
        const hasSku = currentSkus.some((sku: string) => sku.toLowerCase() === soldSku.toLowerCase());
        const linkedSkus = sealed
          ? (hasSku ? currentSkus : [...currentSkus, soldSku])
          : currentSkus.filter((sku: string) => sku.toLowerCase() !== soldSku.toLowerCase());
        await this.stagedRepo.update(
          { id: mainStaged.id },
          {
            notes: stringifyNotes(sealed || linkedSkus.length
              ? {
                  ...(mainNotes || {}),
                  linkedSkus,
                  linkedSkuGroup: {
                    ...(mainNotes?.linkedSkuGroup || {}),
                    mainSku,
                    skus: linkedSkus,
                  },
                }
              : withoutStockLinks(mainNotes)),
          },
        );
      }
    }

    await this.ensurePossibleClientsTable();
    await mgr.query(`DELETE FROM possible_clients WHERE sale_id = $1`, [record.id]);
    await mgr.query(`DELETE FROM sold_records WHERE id = $1`, [record.id]);
    return { ok: true, sync: { eventId: cancellationEventId, ...sync } };
  }

  @Get('sales')
  async listSales(@Headers('authorization') authHeader: string, @Query('owner') owner?: string) {
    const staff = this.requireStaff(authHeader);
    const scope = scopeForStaff(staff, owner);
    const mgr = this.productRepo.manager;
    if (!scope.all && !scope.costs && isAdminStaff(staff)) await assertStoreOwner(mgr, scope.owner);
    await this.ensureSoldRecordsTable();
    await this.salesSync.ensureTable();
    await this.ensurePossibleClientsTable();
    const rows = await mgr.query(`
      SELECT sr.*,
        CASE WHEN photo_staged.sku IS DISTINCT FROM p.sku THEN COALESCE(photo_staged.source_id,sr.product_id) ELSE sr.product_id END AS photos_product_id,
        CASE WHEN p.presentation='sellado' OR photo_staged.presentation='sellado' THEN 'sellado' ELSE COALESCE(p.presentation,photo_staged.presentation) END AS presentation,
        (COALESCE(p.photos_hold,false) OR COALESCE(photo_staged.photos_hold,false)) AS photos_hold,
        COALESCE(p.photos_hold_reason,photo_staged.photos_hold_reason) AS photos_hold_reason,
        GREATEST(COALESCE(jsonb_array_length(photo_pub.images),0),COALESCE(jsonb_array_length(photo_staged.images),0)) AS photo_count,
        sr.sold_at + ($2::int * interval '1 day') AS photos_cleanup_at,
        CASE WHEN photo_staged.sku=sr.sku THEN substring(photo_staged.notes::text from '"accessoryCode": *"?([0-9]+)') END AS accessory_code,
        sync.status AS sync_status,
        sync.remote_status AS sync_remote_status,
        sync.last_error AS sync_error,
        sync.id AS sync_event_id,
        COALESCE(
          NULLIF(sr.product_title, ''),
          p.title,
          (
            SELECT pc.product_title
            FROM possible_clients pc
            WHERE pc.product_id = sr.product_id
              AND pc.request_type IN ('manual-inventory-sale', 'manual-sale')
            ORDER BY pc.purchased_at DESC NULLS LAST, pc.created_at DESC
            LIMIT 1
          )
        ) AS title
      FROM sold_records sr
      LEFT JOIN products p ON p.id = sr.product_id
      LEFT JOIN catalog_public photo_pub ON photo_pub.product_id=sr.product_id
      LEFT JOIN LATERAL (
        SELECT s.* FROM staged_products s WHERE s.sku=sr.sku OR s.source_id=sr.product_id
        ORDER BY (s.sku=sr.sku) DESC LIMIT 1
      ) photo_staged ON true
      LEFT JOIN LATERAL (
        SELECT se.id, se.status, se.remote_status, se.last_error
        FROM sale_sync_events se
        WHERE se.sale_id = sr.id AND se.event_type = 'sale.created'
        ORDER BY se.created_at DESC
        LIMIT 1
      ) sync ON true
      WHERE ($3::boolean OR sr.owner_user_id IS NOT DISTINCT FROM $1)
      ORDER BY sr.sold_at DESC, sr.created_at DESC
    `, [scope.owner, Math.max(1, Number(process.env.SOLD_PHOTO_CLEANUP_DAYS) || 60), scope.all]);
    const isAdmin = String(staff.role).toUpperCase() === 'ADMIN';
    const items = rows.map((row: Record<string, unknown>) => {
      const safe = { ...row };
      // Costo de la venta: solo la tienda dueña (ni el admin ve el de otra tienda).
      if (!canSeeCostsOf(staff, row.owner_user_id)) delete safe.cost_amount;
      if (isAdmin) return safe;
      delete safe.customer_phone;
      // El desglose lleva ingreso, costo y ganancia por accesorio: solo ADMIN.
      delete safe.accesorios_desglose;
      return safe;
    });
    return { items };
  }

  @Post('sales-sync/:eventId/retry')
  async retrySaleSync(
    @Headers('authorization') authHeader: string,
    @Param('eventId') eventId: string,
  ) {
    this.requireAdmin(authHeader);
    return this.salesSync.dispatch(eventId);
  }

  @Post('sales-sync/remote-status')
  async updateSaleSyncRemoteStatus(
    @Headers('x-macso-event-id') eventId: string,
    @Body() body: any,
    @Headers('x-sync-secret') syncSecret?: string,
    @Headers('authorization') authorization?: string,
  ) {
    requireSyncSecret({ secret: syncSecret, authorization });
    const normalizedEventId = String(eventId || '').trim();
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(normalizedEventId)) throw new BadRequestException('invalid event id');
    if (typeof body?.status !== 'string') throw new BadRequestException('invalid status');
    return this.salesSync.updateRemoteStatus(normalizedEventId, body.status.trim(), body.confirmacionAccesoriosStock);
  }

  @Put('sales/:saleId')
  async updateSale(
    @Headers('authorization') authHeader: string,
    @Param('saleId') saleId: string,
    @Body() body: any,
  ) {
    const staff = this.requireStaff(authHeader);
    const mgr = this.productRepo.manager;
    await this.ensureSoldRecordsTable();

    const currentRows = await mgr.query(`SELECT * FROM sold_records WHERE id = $1 LIMIT 1`, [saleId]);
    const current = currentRows[0];
    if (!current) throw new BadRequestException('sale not found');
    this.assertOwnedRecord(staff, current);

    const salePrice = Number(body?.salePrice);
    if (!Number.isFinite(salePrice) || salePrice < 0) throw new BadRequestException('invalid sale price');
    const soldAt = saleDateValue(body?.saleDate, new Date(current.sold_at));
    if (!soldAt) throw new BadRequestException('invalid sale date');
    // Lugar de entrega: opcional; sin el campo se conserva el guardado.
    let salePlaceType: string | null = current.sale_place_type ?? null;
    let saleLocation: string | null = current.sale_location ?? null;
    if (body?.salePlaceType !== undefined) {
      const raw = String(body.salePlaceType || '').trim();
      salePlaceType = ['almacen', 'otro'].includes(raw) ? raw : null;
      saleLocation = salePlaceType === 'otro' ? (normalizeSaleLocation(body?.saleLocation) || null) : null;
      if (salePlaceType === 'otro' && !saleLocation) throw new BadRequestException('Escribe el lugar donde se entregó');
      if (salePlaceType === 'almacen' && current.owner_user_id != null) throw new BadRequestException('Las tiendas no tienen almacén: escribe el lugar donde vendiste');
    }
    // Entrega cobrada: opcional; sin el campo se conserva la guardada.
    const deliveryCost = body?.deliveryCost === undefined ? saleDeliveryCost(current.delivery_cost) : saleDeliveryCost(body.deliveryCost);
    const rows = await mgr.query(
      `UPDATE sold_records
       SET sale_price = $1,
           sold_at = $2,
           sale_place_type = $3,
           sale_location = $4,
           delivery_cost = $6
       WHERE id = $5
       RETURNING *`,
      [salePrice, soldAt, salePlaceType, saleLocation, saleId, deliveryCost],
    );
    // TypeORM/pg devuelve [filas, cantidad] para UPDATE ... RETURNING.
    const updated = (Array.isArray(rows[0]) ? rows[0] : rows)[0];
    const product = await this.productRepo.findOne({ where: { id: current.product_id } });
    let title = String(current.product_title || product?.title || '').trim();
    if (!title) {
      await this.ensurePossibleClientsTable();
      const titleRows = await mgr.query(
        `SELECT product_title FROM possible_clients
         WHERE product_id = $1 AND request_type IN ('manual-inventory-sale', 'manual-sale')
         ORDER BY purchased_at DESC NULLS LAST, created_at DESC LIMIT 1`,
        [current.product_id],
      );
      title = String(titleRows?.[0]?.product_title || '').trim();
    }
    // El formulario solo envía el día; se compara en hora de Lima para no
    // reenviar a Servicios una venta cuyo día no cambió. El lugar de entrega no
    // viaja a Servicios: cambiarlo solo no genera ningún envío.
    const limaDay = (value: Date) => new Date(value.getTime() - 5 * 3600_000).toISOString().slice(0, 10);
    const changed = Number(current.sale_price) !== salePrice
      || Number(current.delivery_cost || 0) !== Number(deliveryCost || 0)
      || limaDay(new Date(current.sold_at)) !== limaDay(soldAt);
    const sync = changed ? await this.salesSync.syncSaleEdit(updated) : null;
    return { ok: true, item: { ...updated, title: title || null }, sync };
  }

  /**
   * Foto del cliente de una venta ya registrada: cambiarla, quitarla o decidir
   * si se muestra en la portada. Cada vendedor solo toca sus propias ventas.
   */
  @Put('sales/:saleId/client-photo')
  async updateSaleClientPhoto(
    @Headers('authorization') authHeader: string,
    @Param('saleId') saleId: string,
    @Body() body: any,
  ) {
    const staff = this.requireStaff(authHeader);
    const mgr = this.productRepo.manager;
    await this.ensureSoldRecordsTable();
    const currentRows = await mgr.query(`SELECT * FROM sold_records WHERE id = $1 LIMIT 1`, [saleId]);
    const current = currentRows[0];
    if (!current) throw new BadRequestException('sale not found');
    this.assertOwnedRecord(staff, current);

    const removing = body?.remove === true;
    const nextPhoto = removing
      ? null
      : body?.clientPhotoUrl !== undefined
        ? clientPhotoUrl(body.clientPhotoUrl)
        : current.client_photo_url || null;
    const nextPublic = typeof body?.public === 'boolean' ? body.public : current.client_photo_public !== false;
    let productImage = current.product_image_url || null;
    if (!productImage && current.product_id) {
      const publicProduct = await this.publicRepo.findOne({ where: { product_id: current.product_id } });
      productImage = primaryImage(publicProduct?.images);
    }
    const rows = await mgr.query(
      `UPDATE sold_records
       SET client_photo_url = $1,
           client_photo_public = $2,
           product_image_url = COALESCE(product_image_url, $3)
       WHERE id = $4
       RETURNING id, client_photo_url, client_photo_public, product_image_url`,
      [nextPhoto, nextPublic, productImage, saleId],
    );
    return { ok: true, item: rows[0] };
  }

  @Get('contact-requests')
  async listContactRequests(@Headers('authorization') authHeader: string) {
    const staff = this.requireStaff(authHeader);
    await this.ensureContactRequestsTable();
    const purchaseRequestsReady = await this.purchaseRequests?.isReady();
    const mgr = this.productRepo.manager;
    const rows = await mgr.query(`
      SELECT
        cr.id,
        cr.cart_id,
        cr.request_type,
        cr.product_id,
        cr.product_title,
        cr.product_color,
        cr.product_price,
        cr.customer_name,
        cr.customer_phone,
        cr.location_scope,
        cr.location_value,
        cr.metadata,
        cr.created_at
      FROM contact_requests cr
      WHERE cr.owner_user_id IS NOT DISTINCT FROM $1
      ${purchaseRequestsReady ? `AND NOT EXISTS (
        SELECT 1 FROM purchase_requests pr
        WHERE pr.contact_request_id = cr.id
          AND pr.owner_user_id IS NOT DISTINCT FROM cr.owner_user_id
          AND pr.status = 'cancelada'
      )` : ''}
      ORDER BY cr.created_at DESC
      LIMIT 500
    `, [this.ownerUserIdForStaff(staff)]);
    return { items: rows };
  }

  /**
   * Ayuda para «Entrega cobrada» al vender: la última solicitud web de ese cliente (primero la que
   * incluye el equipo) y las tarifas de Macsomenos. Un pedido de varios equipos son varias ventas:
   * `registered` avisa que su entrega ya se anotó en una de ellas.
   */
  @Get('sale-delivery')
  async saleDelivery(
    @Headers('authorization') authHeader: string,
    @Query('contact') contact?: string,
    @Query('product') product?: string,
  ) {
    const staff = this.requireStaff(authHeader);
    const owner = this.ownerUserIdForStaff(staff);
    const rates = owner === null ? MALL_RATES : [];
    const phone = String(contact || '').replace(/\D+/g, '').slice(-9);
    if (phone.length !== 9 || !(await this.purchaseRequests?.isReady())) return { rates, request: null };
    await this.ensureSoldRecordsTable();
    const rows = await this.productRepo.manager.query(
      `SELECT pr.number, pr.delivery_option_name, pr.delivery_kind, pr.location_text, pr.district, pr.delivery_cost::float8 AS cost,
         EXISTS (SELECT 1 FROM sold_records sr
           WHERE sr.delivery_cost > 0 AND sr.created_at >= pr.created_at AND sr.owner_user_id IS NOT DISTINCT FROM $1::int
             AND right(regexp_replace(COALESCE(sr.customer_phone, ''), '[^0-9]', '', 'g'), 9) = $2) AS registered
       FROM purchase_requests pr
       WHERE pr.owner_user_id IS NOT DISTINCT FROM $1::int AND pr.status <> 'cancelada'
         AND right(pr.customer_phone, 9) = $2 AND pr.created_at > now() - interval '90 days'
       ORDER BY EXISTS (SELECT 1 FROM purchase_request_items i WHERE i.request_id = pr.id AND i.product_id::text = $3) DESC,
         pr.created_at DESC
       LIMIT 1`,
      [owner, phone, String(product || '')],
    );
    const found = rows[0];
    return {
      rates,
      request: found ? {
        number: found.number,
        place: [found.delivery_option_name, found.location_text, found.district].filter((text, index, all) => text && all.indexOf(text) === index).join(' · '),
        pickup: found.delivery_kind === 'pickup',
        cost: Number(found.cost) || 0,
        registered: Boolean(found.registered),
      } : null,
    };
  }

  @Post('contact-requests/:id/attended')
  async markContactRequestAttended(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const staff = this.requireStaff(authHeader);
    await this.ensureContactRequestsTable();
    await this.ensurePossibleClientsTable();
    const mgr = this.productRepo.manager;
    const rows = await mgr.query(`SELECT * FROM contact_requests WHERE id = $1 LIMIT 1`, [id]);
    const request = rows?.[0];
    if (!request) throw new BadRequestException('contact request not found');
    this.assertOwnedRecord(staff, request);

    const inserted = await mgr.query(
      `
      INSERT INTO possible_clients (
        source_request_id,
        cart_id,
        request_type,
        product_id,
        product_title,
        product_color,
        product_price,
        customer_name,
        customer_phone,
        location_scope,
        location_value,
        metadata,
        owner_user_id
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
      ON CONFLICT (source_request_id) DO UPDATE SET
        cart_id = EXCLUDED.cart_id,
        request_type = EXCLUDED.request_type,
        product_id = EXCLUDED.product_id,
        product_title = EXCLUDED.product_title,
        product_color = EXCLUDED.product_color,
        product_price = EXCLUDED.product_price,
        customer_name = EXCLUDED.customer_name,
        customer_phone = EXCLUDED.customer_phone,
        location_scope = EXCLUDED.location_scope,
        location_value = EXCLUDED.location_value,
        metadata = EXCLUDED.metadata,
        owner_user_id = EXCLUDED.owner_user_id,
        updated_at = now()
      RETURNING *
      `,
      [
        request.id,
        request.cart_id,
        request.request_type,
        request.product_id,
        request.product_title,
        request.product_color,
        request.product_price,
        request.customer_name,
        request.customer_phone,
        request.location_scope,
        request.location_value,
        request.metadata,
        request.owner_user_id,
      ],
    );
    await mgr.query(`DELETE FROM contact_requests WHERE id = $1`, [id]);
    await this.purchaseRequests?.syncFromLegacy(request.id, 'pendiente_confirmacion', staff.username, 'Atendida desde las alertas del panel');
    return { ok: true, item: inserted?.[0] || null };
  }

  /**
   * Opciones del selector «Lugar de venta», contadas solo con las ventas del mismo inventario.
   * Macsomenos (y sus afiliados): Almacén, Delivery, Shalom y los lugares con más de 10 ventas.
   * Vendedor externo (y su equipo): no tiene almacén ni puntos de Macsomenos; escribe dónde vendió
   * y solo aparecen como opción sus propios lugares con más de 10 ventas.
   */
  @Get('sale-places')
  async listSalePlaces(@Headers('authorization') authHeader: string) {
    const staff = this.requireStaff(authHeader);
    await this.ensureSoldRecordsTable();
    await this.ensurePossibleClientsTable();
    const mgr = this.productRepo.manager;
    const owner = this.ownerUserIdForStaff(staff);
    const rows = await mgr.query(`
      SELECT text, sum(n)::int AS n FROM (
        SELECT sale_location AS text, count(*)::int AS n FROM sold_records
         WHERE sale_place_type = 'otro' AND COALESCE(sale_location, '') <> '' AND owner_user_id IS NOT DISTINCT FROM $1::int GROUP BY 1
        UNION ALL
        SELECT sale_location AS text, count(*)::int AS n FROM possible_clients
         WHERE sale_place_type = 'otro' AND COALESCE(sale_location, '') <> '' AND sale_id IS NULL AND owner_user_id IS NOT DISTINCT FROM $1::int GROUP BY 1
      ) places GROUP BY 1
    `, [owner]);
    if (owner !== null) return { fixed: [], warehouse: false, frequent: frequentSalePlaces(rows, [], false) };
    const points = await mgr.query(`SELECT id::text AS id, name, aliases, name_key, alias_keys FROM delivery_points WHERE active`).catch(() => []);
    return {
      fixed: ['Delivery', 'Shalom'],
      warehouse: true,
      malls: MALL_RATES.map((mall) => mall.name),
      frequent: frequentSalePlaces(rows, points).filter((place) => !mallForPlace(place.name)),
    };
  }

  @Get('possible-clients')
  async listPossibleClients(@Headers('authorization') authHeader: string) {
    const staff = this.requireStaff(authHeader);
    await this.ensurePossibleClientsTable();
    const rows = await this.productRepo.manager.query(`
      SELECT *
      FROM possible_clients
      WHERE owner_user_id IS NOT DISTINCT FROM $1
      ORDER BY
        CASE WHEN status = 'pending' THEN 0 ELSE 1 END,
        created_at DESC
      LIMIT 500
    `, [this.ownerUserIdForStaff(staff)]);
    return { items: rows };
  }

  @Put('possible-clients/:id')
  async updatePossibleClient(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const staff = this.requireStaff(authHeader);
    await this.ensurePossibleClientsTable();
    const mgr = this.productRepo.manager;
    const currentRows = await mgr.query(`SELECT * FROM possible_clients WHERE id = $1 LIMIT 1`, [id]);
    const current = currentRows?.[0];
    if (!current) throw new BadRequestException('possible client not found');
    this.assertOwnedRecord(staff, current);

    const firstFilled = (...values: unknown[]) => {
      for (const value of values) {
        if (value !== undefined && value !== null) return value;
      }
      return null;
    };
    const customerName = String(firstFilled(body?.customerName, body?.customer_name, current.customer_name) || '').trim();
    // Solo se normaliza lo que el cliente envía: un contacto legado se conserva tal cual al editar otros campos.
    const phoneInBody = body?.customerPhone !== undefined && body?.customerPhone !== null
      || body?.customer_phone !== undefined && body?.customer_phone !== null;
    const customerPhone = phoneInBody
      ? normalizeCustomerContact(firstFilled(body?.customerPhone, body?.customer_phone))
      : String(current.customer_phone ?? '').trim();
    if (!customerName) throw new BadRequestException('customer name required');
    if (!customerPhone) throw new BadRequestException('Indica el número o usuario de WhatsApp del cliente');

    const productPriceRaw = firstFilled(body?.productPrice, body?.product_price, current.product_price, 0);
    const productPrice = Number(productPriceRaw || 0);
    const customerKind = String(firstFilled(body?.customerKind, body?.customer_kind, current.customer_kind, '') || '').trim();
    const salePlaceType = String(firstFilled(body?.salePlaceType, body?.sale_place_type, current.sale_place_type, '') || '').trim();
    const saleLocationRaw = normalizeSaleLocation(firstFilled(body?.saleLocation, body?.sale_location, current.sale_location, ''));
    const saleLocation = salePlaceType === 'otro' ? saleLocationRaw : '';

    if (customerKind && !['tranquilo', 'medio', 'regateador'].includes(customerKind)) throw new BadRequestException('invalid customer kind');
    if (salePlaceType && !['almacen', 'otro'].includes(salePlaceType)) throw new BadRequestException('invalid sale place');
    if (salePlaceType === 'almacen' && current.owner_user_id != null && body && ('salePlaceType' in body || 'sale_place_type' in body)) throw new BadRequestException('Las tiendas no tienen almacén: escribe el lugar donde vendiste');
    if (salePlaceType === 'otro' && !saleLocation) throw new BadRequestException('sale location required');

    const rows = await mgr.query(
      `
      UPDATE possible_clients
      SET request_type = $2,
          product_title = $3,
          product_color = $4,
          product_price = $5,
          customer_name = $6,
          customer_phone = $7,
          location_scope = $8,
          location_value = $9,
          customer_kind = $10,
          sale_place_type = $11,
          sale_location = $12,
          updated_at = now()
      WHERE id = $1
      RETURNING *
      `,
      [
        id,
        String(firstFilled(body?.requestType, body?.request_type, current.request_type, '') || '').trim() || null,
        String(firstFilled(body?.productTitle, body?.product_title, current.product_title, '') || '').trim() || null,
        String(firstFilled(body?.productColor, body?.product_color, current.product_color, '') || '').trim() || null,
        Number.isFinite(productPrice) ? productPrice : 0,
        customerName,
        customerPhone,
        String(firstFilled(body?.locationScope, body?.location_scope, current.location_scope, '') || '').trim() || null,
        String(firstFilled(body?.locationValue, body?.location_value, current.location_value, '') || '').trim() || null,
        customerKind || null,
        salePlaceType || null,
        saleLocation || null,
      ],
    );
    return { ok: true, item: rows[0] };
  }

  @Post('possible-clients/:id/discard')
  async discardPossibleClient(@Headers('authorization') authHeader: string, @Param('id') id: string) {
    const staff = this.requireStaff(authHeader);
    await this.ensurePossibleClientsTable();
    const currentRows = await this.productRepo.manager.query(`SELECT * FROM possible_clients WHERE id = $1 LIMIT 1`, [id]);
    if (!currentRows[0]) throw new BadRequestException('possible client not found');
    this.assertOwnedRecord(staff, currentRows[0]);
    await this.productRepo.manager.query(`DELETE FROM possible_clients WHERE id = $1`, [id]);
    await this.purchaseRequests?.syncFromLegacy(currentRows[0].source_request_id, 'cancelada', staff.username, 'Descartado desde posibles clientes');
    return { ok: true };
  }

  @Post('possible-clients/:id/purchase')
  async markPossibleClientPurchased(@Headers('authorization') authHeader: string, @Param('id') id: string, @Body() body: any) {
    const staff = this.requireStaff(authHeader);
    await this.ensurePossibleClientsTable();
    const currentRows = await this.productRepo.manager.query(`SELECT * FROM possible_clients WHERE id = $1 LIMIT 1`, [id]);
    if (!currentRows[0]) throw new BadRequestException('possible client not found');
    this.assertOwnedRecord(staff, currentRows[0]);
    const customerKind = String(body?.customerKind || '').trim();
    const salePlaceTypeRaw = String(body?.salePlaceType || '').trim();
    const salePlaceType = ['almacen', 'otro'].includes(salePlaceTypeRaw) ? salePlaceTypeRaw : null;
    const saleLocation = normalizeSaleLocation(body?.saleLocation);
    if (!['tranquilo', 'medio', 'regateador'].includes(customerKind)) throw new BadRequestException('invalid customer kind');
    if (salePlaceType === 'almacen' && currentRows[0].owner_user_id != null) throw new BadRequestException('Las tiendas no tienen almacén: escribe el lugar donde vendiste');
    if (salePlaceType === 'otro' && !saleLocation) throw new BadRequestException('sale location required');
    const photoUrl = clientPhotoUrl(body?.clientPhotoUrl) || currentRows[0].client_photo_url || null;
    const publicProduct = currentRows[0].product_id
      ? await this.publicRepo.findOne({ where: { product_id: currentRows[0].product_id } })
      : null;
    const productImageUrl = currentRows[0].product_image_url || primaryImage(publicProduct?.images);

    const rows = await this.productRepo.manager.query(
      `
      UPDATE possible_clients
      SET status = 'purchased',
          customer_kind = $2,
          sale_place_type = $3,
          sale_location = $4,
          client_photo_url = $5,
          product_image_url = $6,
          purchased_at = now(),
          updated_at = now()
      WHERE id = $1
      RETURNING *
      `,
      [id, customerKind, salePlaceType, salePlaceType === 'otro' ? saleLocation : null, photoUrl, productImageUrl],
    );
    if (!rows?.[0]) throw new BadRequestException('possible client not found');
    await this.purchaseRequests?.syncFromLegacy(currentRows[0].source_request_id, 'entregada', staff.username, 'Marcado como comprado desde posibles clientes');
    return { ok: true, item: rows[0] };
  }

  @Get('analytics/views')
  async listViewAnalytics(@Headers('authorization') authHeader: string, @Query('days') days = '30') {
    this.requireAdmin(authHeader);
    await this.ensureCatalogViewsTable();

    const safeDays = Math.min(365, Math.max(1, Number(days) || 30));
    const rows = await this.viewRepo.manager.query(
      `
        SELECT
          product_id,
          product_slug,
          product_title,
          category,
          session_id,
          created_at
        FROM catalog_views
        WHERE created_at >= now() - ($1::int * interval '1 day')
        ORDER BY created_at DESC
      `,
      [safeDays],
    );

    const totalViews = rows.length;
    const uniqueVisitors = new Set(rows.map((row: any) => String(row.session_id || ''))).size;
    const byCategory = new Map<string, {
      category: string;
      totalViews: number;
      uniqueVisitors: Set<string>;
      lastViewedAt: string;
      products: Map<string, {
        productId: string;
        slug: string;
        title: string;
        totalViews: number;
        uniqueVisitors: Set<string>;
        lastViewedAt: string;
      }>;
    }>();

    for (const row of rows) {
      const category = String(row.category || 'sin categoria');
      const sessionId = String(row.session_id || '');
      const productId = String(row.product_id || '');
      const slug = String(row.product_slug || '');
      const title = String(row.product_title || slug || 'Producto');
      const createdAt = analyticsDateIso(row.created_at);

      if (!byCategory.has(category)) {
        byCategory.set(category, {
          category,
          totalViews: 0,
          uniqueVisitors: new Set<string>(),
          lastViewedAt: createdAt,
          products: new Map(),
        });
      }

      const categoryRow = byCategory.get(category)!;
      categoryRow.totalViews += 1;
      if (sessionId) categoryRow.uniqueVisitors.add(sessionId);
      if (createdAt && (!categoryRow.lastViewedAt || createdAt > categoryRow.lastViewedAt)) {
        categoryRow.lastViewedAt = createdAt;
      }

      if (!categoryRow.products.has(productId)) {
        categoryRow.products.set(productId, {
          productId,
          slug,
          title,
          totalViews: 0,
          uniqueVisitors: new Set<string>(),
          lastViewedAt: createdAt,
        });
      }

      const productRow = categoryRow.products.get(productId)!;
      productRow.totalViews += 1;
      if (sessionId) productRow.uniqueVisitors.add(sessionId);
      if (createdAt && (!productRow.lastViewedAt || createdAt > productRow.lastViewedAt)) {
        productRow.lastViewedAt = createdAt;
      }
    }

    const categories = Array.from(byCategory.values())
      .map((categoryRow) => ({
        category: categoryRow.category,
        totalViews: categoryRow.totalViews,
        uniqueVisitors: categoryRow.uniqueVisitors.size,
        productsCount: categoryRow.products.size,
        lastViewedAt: categoryRow.lastViewedAt,
        products: Array.from(categoryRow.products.values())
          .map((productRow) => ({
            productId: productRow.productId,
            slug: productRow.slug,
            title: productRow.title,
            totalViews: productRow.totalViews,
            uniqueVisitors: productRow.uniqueVisitors.size,
            lastViewedAt: productRow.lastViewedAt,
          }))
          .sort((a, b) => analyticsLastViewedDesc(a, b) || b.totalViews - a.totalViews || a.title.localeCompare(b.title)),
      }))
      .sort((a, b) => analyticsLastViewedDesc(a, b) || analyticsCategoryRank(a.category) - analyticsCategoryRank(b.category) || a.category.localeCompare(b.category));

    return {
      days: safeDays,
      summary: {
        totalViews,
        uniqueVisitors,
        categoriesCount: categories.length,
        productsCount: categories.reduce((sum, category) => sum + category.productsCount, 0),
      },
      categories,
    };
  }
}
