import { BadGatewayException, BadRequestException, ConflictException, Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';

export type ServicesAccessory = { productoId: number; nombre: string; costoCompraUnitario: number | null };
export type ServicesAvailableAccessory = ServicesAccessory & { codigo: string; disponible: number; fusionAccesorioId: number | null };
export type ServicesAccessoriesCard = {
  productoId: number;
  revision: number;
  accesorios: ServicesAccessory[];
  disponibles: ServicesAvailableAccessory[];
};

export type CompatibleModelRow = { id: string; family: 'iphone' | 'ipad' | 'macbook'; range: string; label: string; screen: string; chip: string; year: number };

const TIMEOUT_MS = 8000;
const UNREACHABLE = 'No se pudo contactar a Servicios';

function origin(): string {
  const raw = String(process.env.SERVICES_SALES_SYNC_URL || '').trim();
  try {
    return raw ? new URL(raw).origin : '';
  } catch {
    return '';
  }
}

function cost(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function accessory(raw: any): ServicesAccessory {
  if (!Number.isSafeInteger(raw?.productoId) || typeof raw?.nombre !== 'string' || !raw.nombre.trim()) throw new Error('bad accessory');
  return { productoId: raw.productoId, nombre: raw.nombre.trim().slice(0, 120), costoCompraUnitario: cost(raw.costoCompraUnitario) };
}

/** Cliente de la ficha de accesorios por equipo de Servicios (autenticado con CATALOG_SYNC_SECRET). */
@Injectable()
export class ServicesAccessoriesClient {
  private async request(method: 'GET' | 'PUT', sku: string, body?: unknown, path?: string): Promise<any> {
    const base = origin();
    const secret = String(process.env.CATALOG_SYNC_SECRET || '').trim();
    if (!base || !secret) throw new ServiceUnavailableException('Falta configurar la conexión con Servicios.');
    let response: Response;
    try {
      response = await fetch(`${base}${path ?? `/integrations/catalog-sales/product-accessories/${encodeURIComponent(sku)}`}`, {
        method,
        headers: { 'x-sync-secret': secret, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(TIMEOUT_MS),
        // El secreto nunca debe seguirse hacia otro destino.
        redirect: 'error',
      });
    } catch {
      throw new BadGatewayException(UNREACHABLE);
    }
    const result: any = await response.json().catch(() => null);
    if (!response.ok) {
      const raw = result?.message;
      const message = (Array.isArray(raw) ? raw.join('; ') : typeof raw === 'string' ? raw : '').trim().slice(0, 300);
      if (response.status === 400) throw new BadRequestException(message || 'Este equipo no está vinculado a Servicios');
      if (response.status === 404) throw new NotFoundException(message || 'Equipo no encontrado en Servicios');
      if (response.status === 409) throw new ConflictException(message || 'La ficha cambió. Vuelve a cargar los accesorios.');
      throw new BadGatewayException(UNREACHABLE);
    }
    return result;
  }

  async get(sku: string): Promise<ServicesAccessoriesCard> {
    const result = await this.request('GET', sku);
    try {
      if (!Number.isSafeInteger(result?.revision) || result.revision < 0 || !Array.isArray(result?.accesorios) || !Array.isArray(result?.disponibles)) throw new Error('bad card');
      return {
        productoId: Number(result.productoId),
        revision: result.revision,
        accesorios: result.accesorios.map(accessory),
        disponibles: result.disponibles.map((raw: any) => {
          const base = accessory(raw);
          const code = String(raw?.codigoInventario ?? '').trim().replace(/^ACC-/i, '');
          if (!code || !Number.isFinite(Number(raw?.disponible)) || Number(raw.disponible) < 0) throw new Error('bad available');
          // Lotes fusionados en Servicios comparten fusionAccesorioId: el panel los muestra como una sola opción.
          const fusion = Number(raw?.fusionAccesorioId);
          return { ...base, codigo: `ACC-${code}`, disponible: Math.floor(Number(raw.disponible)), fusionAccesorioId: Number.isSafeInteger(fusion) && fusion > 0 ? fusion : null };
        }),
      };
    } catch {
      throw new BadGatewayException(UNREACHABLE);
    }
  }

  async put(sku: string, revision: number, productoIds: number[]): Promise<{ revision: number; accesorios: ServicesAccessory[] }> {
    const result = await this.request('PUT', sku, { revision, productoIds });
    try {
      if (!Number.isSafeInteger(result?.revision) || result.revision < 0 || !Array.isArray(result?.accesorios)) throw new Error('bad response');
      return { revision: result.revision, accesorios: result.accesorios.map(accessory) };
    } catch {
      throw new BadGatewayException(UNREACHABLE);
    }
  }

  /** Catálogo de modelos Apple de Servicios; descarta las filas mal formadas. */
  async compatibleModels(): Promise<CompatibleModelRow[]> {
    let result: any;
    try {
      result = await this.request('GET', '', undefined, '/integrations/catalog-accessories/compatible-models');
    } catch (error) {
      // Solo la falta de configuración (503) se distingue; el resto no expone rutas ni mensajes internos de Servicios.
      if (error instanceof ServiceUnavailableException) throw error;
      throw new BadGatewayException('No se pudo cargar el catálogo de modelos de Servicios');
    }
    if (!Array.isArray(result)) throw new BadGatewayException('No se pudo cargar el catálogo de modelos de Servicios');
    const rows: CompatibleModelRow[] = [];
    for (const raw of result) {
      const text = (value: unknown, max: number) => (typeof value === 'string' && value.trim().length <= max ? value.trim() : null);
      const family = raw?.family;
      const id = text(raw?.id, 120);
      const range = text(raw?.range, 120);
      const label = text(raw?.label, 120);
      const screen = text(raw?.screen, 60); // vacío admitido: la cascada lo agrupa como «Sin tamaño»
      const chip = text(raw?.chip, 60); // vacío admitido
      const year = Number(raw?.year);
      if (!id || !range || !label || screen === null || chip === null || !['iphone', 'ipad', 'macbook'].includes(family) || !Number.isInteger(year) || year < 2000 || year > 2100) continue;
      rows.push({ id, family, range, label, screen, chip, year });
      if (rows.length >= 1000) break;
    }
    return rows;
  }
}
