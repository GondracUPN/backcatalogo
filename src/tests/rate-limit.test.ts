import { strict as assert } from 'assert';
import { allowRequest, limitRequest, resetRateLimitsForTests, visitorIp } from '../utils/rate-limit';

// Ventana: agota el cupo, no mezcla claves ni ámbitos y se renueva al vencer.
for (let i = 0; i < 3; i += 1) assert.equal(allowRequest('a', 'x', 3, 1000, 0), true);
assert.equal(allowRequest('a', 'x', 3, 1000, 999), false);
assert.equal(allowRequest('a', 'y', 3, 1000, 999), true);
assert.equal(allowRequest('b', 'x', 3, 1000, 999), true);
assert.equal(allowRequest('a', 'x', 3, 1000, 1000), true);
// Sin IP conocida no se limita: se bloquearía a todos los clientes a la vez.
for (let i = 0; i < 10; i += 1) assert.equal(allowRequest('a', '', 1, 1000, 0), true);

resetRateLimitsForTests();
limitRequest('c', 'x', 1, 60_000, 'Espera');
assert.throws(() => limitRequest('c', 'x', 1, 60_000, 'Espera'), (error: any) => error.getStatus() === 429 && error.message === 'Espera');

// Con muchas claves la memoria queda acotada: las más antiguas se olvidan.
resetRateLimitsForTests();
for (let i = 0; i < 20_001; i += 1) allowRequest('d', String(i), 1, 60_000, 0);
assert.equal(allowRequest('d', '20000', 1, 60_000, 0), false);
assert.equal(allowRequest('d', '0', 1, 60_000, 0), true);

// La cabecera de Cloudflare solo vale en Render; fuera, cualquiera podría inventarla.
const previous = process.env.RENDER;
delete process.env.RENDER;
const forged = { ip: '10.0.0.1', headers: { 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '5.6.7.8' } };
assert.equal(visitorIp(forged), '10.0.0.1');
assert.equal(visitorIp({ ip: '::ffff:127.0.0.1' }), '127.0.0.1');
assert.equal(visitorIp(undefined), '');
process.env.RENDER = 'true';
assert.equal(visitorIp(forged), '1.2.3.4');
assert.equal(visitorIp({ ip: '10.0.0.1', headers: {} }), '');
assert.equal(visitorIp({ headers: { 'cf-connecting-ip': 'basura' } }), '');
const v6 = (ip: string) => visitorIp({ headers: { 'cf-connecting-ip': ip } });
assert.equal(v6('2001:db8:1:2:3:4:5:6'), v6('2001:0db8:0001:0002::9'));
assert.notEqual(v6('2001:db8:1:2::1'), v6('2001:db8:1:3::1'));
if (previous === undefined) delete process.env.RENDER; else process.env.RENDER = previous;

resetRateLimitsForTests();
console.log('rate-limit.test.ts ok');
