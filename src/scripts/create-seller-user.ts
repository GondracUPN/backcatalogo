import 'reflect-metadata';
import * as bcrypt from 'bcryptjs';
import { DataSource } from 'typeorm';
import { User } from '../entities/user.entity';
import { ensureSellerProfilesTable, normalizeSkuPrefix, normalizeWhatsappPhone } from '../modules/sellers/seller-profiles.store';

/**
 * Crea un vendedor externo (rol VENDEDOR, sin afiliación a Macsomenos) en la base de DATABASE_URL.
 * Uso: SELLER_USERNAME=... SELLER_PASSWORD=... [SELLER_SKU_PREFIX=VP] [SELLER_WHATSAPP=9xxxxxxxx] npx ts-node src/scripts/create-seller-user.ts
 * La contraseña nunca se imprime. Si el usuario ya existe, no lo modifica.
 */
async function main() {
  const username = String(process.env.SELLER_USERNAME || '').trim();
  const password = String(process.env.SELLER_PASSWORD || '');
  if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) throw new Error('SELLER_USERNAME no válido (3 a 40 letras, números, puntos o guiones).');
  if (password.length < 10) throw new Error('SELLER_PASSWORD debe tener al menos 10 caracteres.');
  const skuPrefix = normalizeSkuPrefix(process.env.SELLER_SKU_PREFIX);
  const whatsapp = normalizeWhatsappPhone(process.env.SELLER_WHATSAPP);

  const db: DataSource = require('../data-source').default;
  await db.initialize();
  try {
    const users = db.getRepository(User);
    if (await users.findOneBy({ username })) {
      console.log(`El usuario ${username} ya existe; no se modificó.`);
      return;
    }
    await ensureSellerProfilesTable(db);
    const user = await users.save(users.create({ username, role: 'VENDEDOR', canViewServiceInventory: false, passwordHash: await bcrypt.hash(password, 10) }));
    await db.query(
      `INSERT INTO seller_profiles (user_id, sku_prefix, whatsapp_phone) VALUES ($1, $2, $3) ON CONFLICT (user_id) DO NOTHING`,
      [user.id, skuPrefix, whatsapp],
    );
    console.log(`Vendedor externo ${username} creado (id ${user.id}${skuPrefix ? `, código SKU ${skuPrefix}` : ''}).`);
  } finally {
    await db.destroy();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
