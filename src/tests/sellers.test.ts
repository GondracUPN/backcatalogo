import 'reflect-metadata';
import assert from 'node:assert/strict';
import { PGlite } from '@electric-sql/pglite';
import { canDeleteDirectly, ownerUserIdForStaff, sellerKind } from '../utils/staff-auth';
import {
  nextSellerSkuNumber, normalizeSkuNumber, normalizeSkuPrefix, normalizeWhatsappPhone, publicSellerContacts, SELLER_PROFILES_DDL,
} from '../modules/sellers/seller-profiles.store';
import {
  claimDeleteRequest, createDeleteRequest, DELETE_REQUESTS_DDL, finishDeleteRequest, listDeleteRequests, loadDeleteRequest, releaseDeleteRequest, resolveDeleteRequest,
} from '../modules/sellers/delete-requests.store';
import { sessionStillValid } from '../modules/auth/staff-session.guard';
import { SellersController } from '../modules/sellers/sellers.controller';
import { AuthController } from '../modules/auth/auth.controller';

function pure() {
  const admin = { sub: 1, role: 'ADMIN', canViewServiceInventory: false, parentUserId: null };
  const affiliated = { sub: 2, role: 'VENDEDOR', canViewServiceInventory: true, parentUserId: null };
  const external = { sub: 3, role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null };
  const team = { sub: 4, role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: 3 };
  // Dueño efectivo: Macsomenos (null), el externo, y su equipo trabaja con los datos del externo.
  assert.deepEqual([admin, affiliated, external, team].map(ownerUserIdForStaff), [null, null, 3, 3]);
  assert.equal(ownerUserIdForStaff({ sub: 9, role: 'VENDEDOR', canViewServiceInventory: false }), 9); // token antiguo sin parentUserId
  assert.deepEqual([admin, affiliated, external, team].map(sellerKind), ['admin', 'affiliated', 'external', 'team']);
  // Borran directamente solo el admin y el externo dueño; afiliado y equipo solicitan.
  assert.deepEqual([admin, affiliated, external, team].map(canDeleteDirectly), [true, false, true, false]);

  assert.equal(normalizeSkuPrefix(' jp '), 'JP');
  assert.equal(normalizeSkuPrefix(''), null);
  for (const bad of ['MS', 'prev', 'SVC', 'ACC', 'REC', 'PREVMS', 'MSX', 'SVC2', 'ACCJP']) assert.throws(() => normalizeSkuPrefix(bad), /reservado/);
  for (const bad of ['J', '1AB', 'ABCDEFG', 'A-B']) assert.throws(() => normalizeSkuPrefix(bad), /2 a 6/);
  assert.equal(normalizeWhatsappPhone('987 654 321'), '51987654321');
  assert.equal(normalizeWhatsappPhone('+1 (305) 555-0100'), '13055550100');
  assert.equal(normalizeWhatsappPhone(''), null);
  assert.throws(() => normalizeWhatsappPhone('123'), /8 y 15/);
  assert.equal(normalizeSkuNumber('JP-12', 'JP'), '12');
  assert.equal(normalizeSkuNumber('jp12', 'JP'), '12');
  assert.equal(normalizeSkuNumber(' 0045 ', 'JP'), '0045');
  assert.equal(normalizeSkuNumber('', 'JP'), null);
  assert.throws(() => normalizeSkuNumber('12/3', 'JP'), /letras, números/);
}

async function main() {
  pure();
  const pg = new PGlite();
  const query = async (sql: string, params: any[] = []) => (await pg.query(sql, params)).rows;
  await pg.exec(`
    CREATE TABLE "User" (id serial PRIMARY KEY, username text UNIQUE NOT NULL, "passwordHash" text NOT NULL, role text NOT NULL,
      can_view_service_inventory boolean NOT NULL DEFAULT false, "createdAt" timestamptz NOT NULL DEFAULT now());
    INSERT INTO "User" (id, username, "passwordHash", role, can_view_service_inventory) VALUES
      (1, 'admin', 'x', 'ADMIN', false), (2, 'afiliado', 'x', 'VENDEDOR', true), (3, 'externo', 'x', 'VENDEDOR', false), (5, 'otro', 'x', 'VENDEDOR', false);
    SELECT setval(pg_get_serial_sequence('"User"', 'id'), 10);
    CREATE TABLE staged_products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku text);
    CREATE TABLE products (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), sku text);
  `);
  for (const sql of [...SELLER_PROFILES_DDL, ...DELETE_REQUESTS_DDL]) await pg.exec(sql);

  // Repositorio de usuarios mínimo sobre PGlite (lo que usa SellersController).
  const toUser = (row: any) => row && { id: row.id, username: row.username, passwordHash: row.passwordHash, role: row.role, canViewServiceInventory: row.can_view_service_inventory };
  const userRepo = (run: typeof query): any => ({
    findOne: async ({ where }: any) => toUser((where.id !== undefined
      ? await run(`SELECT * FROM "User" WHERE id = $1`, [where.id])
      : await run(`SELECT * FROM "User" WHERE username = $1`, [where.username]))[0]),
    create: (row: any) => row,
    save: async (row: any) => toUser((await run(`INSERT INTO "User" (username, "passwordHash", role, can_view_service_inventory) VALUES ($1,$2,$3,$4) RETURNING *`,
      [row.username, row.passwordHash, row.role, row.canViewServiceInventory]))[0]),
    delete: async ({ id }: any) => run(`DELETE FROM "User" WHERE id = $1`, [id]),
  });
  const manager: any = {
    query,
    transaction: async (fn: any) => {
      await pg.query('BEGIN');
      try { const out = await fn({ query, getRepository: () => userRepo(query) }); await pg.query('COMMIT'); return out; } catch (error) { await pg.query('ROLLBACK'); throw error; }
    },
  };
  const usersRepo = { ...userRepo(query), manager };
  const tokens: Record<string, any> = {
    admin: { sub: 1, username: 'admin', role: 'ADMIN', canViewServiceInventory: false, parentUserId: null },
    afiliado: { sub: 2, username: 'afiliado', role: 'VENDEDOR', canViewServiceInventory: true, parentUserId: null },
    externo: { sub: 3, username: 'externo', role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null },
    otro: { sub: 5, username: 'otro', role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null },
  };
  const auth: any = { verifyToken: (token: string) => { if (!tokens[token]) throw new Error('bad'); return tokens[token]; } };
  const controller = new SellersController(auth, usersRepo as any);
  const as = (who: string) => `Bearer ${who}`;

  // Solo el vendedor externo dueño configura su perfil y su equipo.
  await assert.rejects(() => controller.profile(as('admin')), /Forbidden/);
  await assert.rejects(() => controller.profile(as('afiliado')), /Solo el vendedor externo/);
  assert.deepEqual(await controller.profile(as('externo')), { username: 'externo', whatsappPhone: '', whatsappMessage: '', skuPrefix: '', pickupPoint: '' });
  await assert.rejects(() => controller.saveProfile(as('externo'), { skuPrefix: 'MS' }), /reservado/);
  await assert.rejects(() => controller.saveProfile(as('externo'), { whatsappMessage: 'x'.repeat(501) }), /500/);
  await assert.rejects(() => controller.saveProfile(as('externo'), { pickupPoint: 'x'.repeat(201) }), /200/);
  const saved = await controller.saveProfile(as('externo'), { whatsappPhone: '987 654 321', whatsappMessage: 'Hola, me interesa {producto} ({sku})', skuPrefix: 'jp', pickupPoint: '  Av. Larco 123,   Miraflores ' });
  assert.deepEqual(saved, { username: 'externo', whatsappPhone: '51987654321', whatsappMessage: 'Hola, me interesa {producto} ({sku})', skuPrefix: 'JP', pickupPoint: 'Av. Larco 123, Miraflores' });
  // El código es único entre vendedores (sin distinguir mayúsculas).
  await assert.rejects(() => controller.saveProfile(as('otro'), { skuPrefix: 'Jp' }), /ya lo usa otro vendedor/);
  assert.equal((await controller.saveProfile(as('otro'), { skuPrefix: 'LM' })).skuPrefix, 'LM');

  // Contacto público: todo dueño externo tiene entrada (sus fichas no son de Macsomenos); número y recojo solo si los configuró.
  const contacts = await publicSellerContacts(manager, [3, 5, 8, null, undefined]);
  assert.deepEqual(contacts.get(3), { whatsapp: '51987654321', message: 'Hola, me interesa {producto} ({sku})', pickup: 'Av. Larco 123, Miraflores' });
  assert.deepEqual(contacts.get(5), { whatsapp: '', message: null, pickup: null }); // perfil sin número ni recojo
  assert.deepEqual(contacts.get(8), { whatsapp: '', message: null, pickup: null }); // sin perfil
  assert.equal(contacts.size, 3);
  // Si la BD falla, igualmente se marcan como externos (sin recojo gratis de Macsomenos): nunca rompe el catálogo.
  assert.deepEqual((await publicSellerContacts({ query: async () => { throw new Error('caído'); } }, [3])).get(3), { whatsapp: '', message: null, pickup: null });
  // Vaciar el punto de recojo lo quita.
  assert.equal((await controller.saveProfile(as('externo'), { whatsappPhone: '51987654321', whatsappMessage: 'Hola, me interesa {producto} ({sku})', skuPrefix: 'JP', pickupPoint: '' })).pickupPoint, '');
  assert.equal((await publicSellerContacts(manager, [3])).get(3)?.pickup, null);

  // SKU siguiente por código.
  await query(`INSERT INTO staged_products (sku) VALUES ('JP-7'), ('JP-12'), ('JP-ABC'), ('MS-99')`);
  await query(`INSERT INTO products (sku) VALUES ('JP-3')`);
  assert.equal(await nextSellerSkuNumber(manager, 'JP'), '13');
  assert.equal(await nextSellerSkuNumber(manager, 'ZZ'), '1');
  // Números enormes: la BD calcula el siguiente con precisión exacta, sin desbordar ni repetir.
  await query(`INSERT INTO staged_products (sku) VALUES ('ZZ-999999999'), ('ZZ-1000000000')`);
  assert.equal(await nextSellerSkuNumber(manager, 'ZZ'), '1000000001');
  assert.equal(await nextSellerSkuNumber(manager, 'ZZ', 2), '1000000003');
  await query(`INSERT INTO staged_products (sku) VALUES ('YY-99999999999999999999')`);
  assert.equal(await nextSellerSkuNumber(manager, 'YY'), '100000000000000000000');

  // Equipo: crea vendedores enlazados, siempre sin acceso a Macsomenos.
  await assert.rejects(() => controller.createTeamMember(as('afiliado'), { username: 'x123', password: '1234567890' }), /Solo el vendedor externo/);
  await assert.rejects(() => controller.createTeamMember(as('externo'), { username: 'ab', password: '1234567890' }), /3 a 40/);
  await assert.rejects(() => controller.createTeamMember(as('externo'), { username: 'ayudante', password: 'corta' }), /10 caracteres/);
  await assert.rejects(() => controller.createTeamMember(as('externo'), { username: 'otro', password: '1234567890' }), /ya existe/);
  const member = await controller.createTeamMember(as('externo'), { username: 'ayudante', password: '1234567890', role: 'ADMIN', canViewServiceInventory: true } as any);
  const row: any = (await query(`SELECT u.role, u.can_view_service_inventory, p.parent_user_id FROM "User" u JOIN seller_profiles p ON p.user_id = u.id WHERE u.id = $1`, [member.id]))[0];
  assert.deepEqual([row.role, row.can_view_service_inventory, row.parent_user_id], ['VENDEDOR', false, 3]);
  assert.deepEqual((await controller.team(as('externo'))).items.map((m: any) => m.username), ['ayudante']);
  assert.deepEqual((await controller.team(as('otro'))).items, []);
  // La cuenta del equipo ve el código de su vendedor, pero no su perfil.
  tokens.ayudante = { sub: member.id, username: 'ayudante', role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: 3 };
  assert.deepEqual(await controller.skuPrefix(as('ayudante')), { skuPrefix: 'JP' });
  assert.deepEqual(await controller.skuPrefix(as('afiliado')), { skuPrefix: '' });
  await assert.rejects(() => controller.profile(as('ayudante')), /Solo el vendedor externo/);
  await assert.rejects(() => controller.createTeamMember(as('ayudante'), { username: 'sub2', password: '1234567890' }), /Solo el vendedor externo/);
  // Sesión: el token debe seguir coincidiendo con la cuenta (rol, afiliación y vendedor dueño).
  assert.equal(await sessionStillValid(manager, { sub: member.id, role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: 3 }), true);
  assert.equal(await sessionStillValid(manager, { sub: member.id, role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null }), false);
  assert.equal(await sessionStillValid(manager, { sub: 3, role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null }), true);
  assert.equal(await sessionStillValid(manager, { sub: 2, role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: null }), false);
  assert.equal(await sessionStillValid(manager, { sub: 1, role: 'ADMIN', canViewServiceInventory: false, parentUserId: null }), true);
  assert.equal(await sessionStillValid(manager, { sub: 99, role: 'ADMIN', canViewServiceInventory: false, parentUserId: null }), false);
  // El admin no puede quitarle el carácter de externo a un vendedor con equipo.
  const users = new AuthController(auth, usersRepo as any);
  await assert.rejects(() => users.updateUser(as('admin'), '3', { role: 'vendedor', canViewServiceInventory: true }), /cuentas en su equipo/);
  await assert.rejects(() => users.updateUser(as('admin'), '3', { role: 'admin' }), /cuentas en su equipo/);
  await assert.rejects(() => users.deleteUser(as('admin'), '3'), /cuentas en su equipo/);
  // Si el admin ya lo hizo afiliado, su sesión antigua no puede crear cuentas de equipo.
  await query(`UPDATE "User" SET can_view_service_inventory = true WHERE id = 3`);
  await assert.rejects(() => controller.createTeamMember(as('externo'), { username: 'tarde', password: '1234567890' }), /Solo el vendedor externo/);
  assert.equal((await query(`SELECT 1 FROM "User" WHERE username = 'tarde'`)).length, 0);
  await query(`UPDATE "User" SET can_view_service_inventory = false WHERE id = 3`);
  // Si el admin convierte la cuenta en administrador, su antiguo vendedor ya no puede borrarla.
  await query(`UPDATE "User" SET role = 'ADMIN' WHERE id = $1`, [member.id]);
  await assert.rejects(() => controller.deleteTeamMember(as('externo'), String(member.id)), /no es de tu equipo/);
  assert.equal(await sessionStillValid(manager, { sub: member.id, role: 'VENDEDOR', canViewServiceInventory: false, parentUserId: 3 }), false);
  await query(`UPDATE "User" SET role = 'VENDEDOR' WHERE id = $1`, [member.id]);
  // Otro vendedor no puede borrar cuentas ajenas.
  await assert.rejects(() => controller.deleteTeamMember(as('otro'), String(member.id)), /no es de tu equipo/);
  assert.deepEqual(await controller.deleteTeamMember(as('externo'), String(member.id)), { ok: true });
  assert.equal((await query(`SELECT 1 FROM "User" WHERE id = $1`, [member.id])).length, 0);

  // Solicitudes de eliminación: una pendiente por producto, por ámbito de aprobación.
  const stagedId = '11111111-1111-4111-8111-111111111111';
  const first = await createDeleteRequest(manager, { action: 'delete', stagedId, sku: 'MS-1', title: 'iPhone', ownerUserId: null, requestedBy: 2, requestedByName: 'afiliado' });
  assert.equal(first.created, true);
  const again = await createDeleteRequest(manager, { action: 'delete', stagedId, sku: 'MS-1', title: 'iPhone', ownerUserId: null, requestedBy: 2, requestedByName: 'afiliado' });
  assert.deepEqual([again.created, again.request.id], [false, first.request.id]);
  const unpublish = await createDeleteRequest(manager, { action: 'unpublish', productId: stagedId, sku: 'MS-1', title: 'iPhone', ownerUserId: null, requestedBy: 2, requestedByName: 'afiliado' });
  assert.equal(unpublish.created, true); // otra acción sobre el mismo producto es otra solicitud
  await createDeleteRequest(manager, { action: 'delete', stagedId: '22222222-2222-4222-8222-222222222222', title: 'Mac', ownerUserId: 3, requestedBy: 4, requestedByName: 'ayudante' });
  assert.equal((await listDeleteRequests(manager, null)).length, 2);
  assert.equal((await listDeleteRequests(manager, 3)).length, 1);
  assert.equal(await loadDeleteRequest(manager, first.request.id, 3), null); // el externo no ve las de Macsomenos
  assert.equal(await resolveDeleteRequest(manager, first.request.id, 'approved', 1), true);
  assert.equal(await resolveDeleteRequest(manager, first.request.id, 'rejected', 1), false); // ya resuelta
  assert.equal((await listDeleteRequests(manager, null, 'approved')).length, 1);
  // Aprobar reserva la solicitud: un rechazo simultáneo ya no la cierra; si la aprobación falla, vuelve a pendiente.
  const teamRequest = (await listDeleteRequests(manager, 3))[0];
  assert.equal(await claimDeleteRequest(manager, teamRequest.id), true);
  assert.equal(await claimDeleteRequest(manager, teamRequest.id), false);
  assert.equal(await resolveDeleteRequest(manager, teamRequest.id, 'rejected', 3), false);
  await releaseDeleteRequest(manager, teamRequest.id);
  assert.equal((await listDeleteRequests(manager, 3)).length, 1);
  assert.equal(await claimDeleteRequest(manager, teamRequest.id), true);
  await finishDeleteRequest(manager, teamRequest.id, 3);
  assert.equal((await listDeleteRequests(manager, 3, 'approved')).length, 1);
  // Resuelta la anterior, se puede volver a pedir.
  assert.equal((await createDeleteRequest(manager, { action: 'delete', stagedId, title: 'iPhone', ownerUserId: null, requestedBy: 2, requestedByName: 'afiliado' })).created, true);

  console.log('sellers.test.ts ok');
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
