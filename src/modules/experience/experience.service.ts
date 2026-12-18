import { BadRequestException, Injectable } from '@nestjs/common';
import { DataSource } from 'typeorm';
import { runOnce } from '../../utils/run-once';

// «Configuración > Experiencia de compra y SEO»: cuatro mejoras independientes.
// Se guardan en la tabla existente catalog_settings (clave/valor jsonb), sin
// migraciones ni cambios en productos, precios, ventas o pedidos.

export const EXPERIENCE_SETTINGS_KEY = 'shopping_experience';
export const EXPERIENCE_FLAG_KEYS = ['pricing', 'delivery', 'home', 'productPages'] as const;
export type ExperienceFlagKey = (typeof EXPERIENCE_FLAG_KEYS)[number];
export type ExperienceFlags = Record<ExperienceFlagKey, boolean>;
export type ExperienceSettings = ExperienceFlags & { updatedAt: string | null; updatedBy: string | null };

/** Inicialmente todo desactivado: el público ve la presentación anterior. */
export const DEFAULT_EXPERIENCE_FLAGS: ExperienceFlags = { pricing: false, delivery: false, home: false, productPages: false };

/** Normaliza un valor guardado. Cualquier dato extraño cuenta como «desactivado». */
export function normalizeExperience(raw: unknown): ExperienceSettings {
  const value = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  const flags = { ...DEFAULT_EXPERIENCE_FLAGS };
  for (const key of EXPERIENCE_FLAG_KEYS) flags[key] = value[key] === true;
  return {
    ...flags,
    updatedAt: typeof value.updatedAt === 'string' ? value.updatedAt : null,
    updatedBy: typeof value.updatedBy === 'string' ? value.updatedBy.slice(0, 80) : null,
  };
}

/** Valida la petición del panel: solo booleanos de las cuatro claves conocidas. */
export function validateExperienceInput(body: unknown): ExperienceFlags {
  const input = body && typeof body === 'object' ? (body as Record<string, unknown>) : null;
  if (!input) throw new BadRequestException('Configuración inválida');
  const unknownKeys = Object.keys(input).filter((key) => !(EXPERIENCE_FLAG_KEYS as readonly string[]).includes(key));
  if (unknownKeys.length) throw new BadRequestException(`Opciones desconocidas: ${unknownKeys.join(', ')}`);
  const flags = { ...DEFAULT_EXPERIENCE_FLAGS };
  for (const key of EXPERIENCE_FLAG_KEYS) {
    if (typeof input[key] !== 'boolean') throw new BadRequestException(`${key} debe ser verdadero o falso`);
    flags[key] = input[key] as boolean;
  }
  return flags;
}

/** Solo lo que necesita la web pública (sin quién ni cuándo). */
export function publicExperience(settings: ExperienceSettings): ExperienceFlags {
  const flags = { ...DEFAULT_EXPERIENCE_FLAGS };
  for (const key of EXPERIENCE_FLAG_KEYS) flags[key] = settings[key] === true;
  return flags;
}

@Injectable()
export class ExperienceService {
  constructor(private readonly dataSource: DataSource) {}

  private ensureTable() {
    return runOnce('experience:catalog_settings', async () => {
      await this.dataSource.query(`
        CREATE TABLE IF NOT EXISTS catalog_settings (
          key text PRIMARY KEY,
          value jsonb NOT NULL DEFAULT '{}'::jsonb,
          created_at timestamptz NOT NULL DEFAULT now(),
          updated_at timestamptz NOT NULL DEFAULT now()
        )
      `);
    });
  }

  async get(): Promise<ExperienceSettings> {
    await this.ensureTable();
    const rows = await this.dataSource.query(`SELECT value FROM catalog_settings WHERE key = $1 LIMIT 1`, [EXPERIENCE_SETTINGS_KEY]);
    return normalizeExperience(rows?.[0]?.value);
  }

  async save(body: unknown, username: string): Promise<ExperienceSettings> {
    const flags = validateExperienceInput(body);
    await this.ensureTable();
    const value = { ...flags, updatedAt: new Date().toISOString(), updatedBy: String(username || '').slice(0, 80) || null };
    const rows = await this.dataSource.query(
      `INSERT INTO catalog_settings (key, value, created_at, updated_at)
       VALUES ($1, $2::jsonb, now(), now())
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()
       RETURNING value`,
      [EXPERIENCE_SETTINGS_KEY, JSON.stringify(value)],
    );
    return normalizeExperience(rows?.[0]?.value ?? value);
  }
}
