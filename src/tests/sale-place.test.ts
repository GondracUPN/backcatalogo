import assert from 'node:assert/strict';
import { frequentSalePlaces, normalizeSaleLocation, saleDestinations } from '../utils/sale-place';

assert.equal(normalizeSaleLocation(' delivery '), 'Delivery');
assert.equal(normalizeSaleLocation('SHALOM'), 'Shalom');
assert.equal(normalizeSaleLocation('Jockey  Plaza'), 'Jockey Plaza');

const rows = [
  { text: 'Jockey Plaza', n: 8 }, { text: 'CC Jockey Plaza', n: 3 },   // 11 -> entra
  { text: 'Miraflores', n: 10 },                                       // 10 -> no (más de 10)
  { text: 'delivery', n: 50 }, { text: 'Shalom', n: 40 },              // fijos -> excluidos
  { text: 'megaplaza', n: 6 }, { text: 'Mega Plaza Norte', n: 6 },     // punto con alias
];
const points = [{ id: 'p1', name: 'Megaplaza', aliases: ['Mega Plaza Norte'] }];
assert.deepEqual(frequentSalePlaces(rows, points), [{ name: 'Megaplaza', count: 12 }, { name: 'Jockey Plaza', count: 11 }]);
// Vendedor externo: sin opciones fijas, Delivery cuenta como cualquier lugar con más de 10 ventas.
assert.deepEqual(frequentSalePlaces(rows, [], false).map((p) => p.name), ['delivery', 'Shalom', 'Jockey Plaza']);

// Centros comerciales: se guardan con su nombre oficial; un distrito no se confunde con uno de ellos.
assert.deepEqual(['CC Jockey Plaza', 'centro civico', 'San Borja', 'Miraflores'].map(normalizeSaleLocation), ['Jockey Plaza', 'Real Plaza Centro Cívico', 'San Borja', 'Miraflores']);
assert.deepEqual(saleDestinations([
  { text: 'Delivery', sales: 4, revenue: 400, delivery: 0 }, { text: null, sales: 1, revenue: 100, delivery: 0 },
  { text: 'Centro Civico', sales: 2, revenue: 200, delivery: 0 }, { text: 'Real Plaza Centro Cívico', sales: 1, revenue: 100, delivery: 10 },
  { text: 'miraflores', sales: 1, revenue: 100, delivery: 15 }, { text: 'Miraflores', sales: 2, revenue: 300, delivery: 30 },
  { text: 'Shalom', sales: 1, revenue: 50, delivery: 0 },
]), [
  { name: 'Delivery sin destino anotado', kind: 'unknown', sales: 5, revenue: 500, delivery: 0 },
  { name: 'Miraflores', kind: 'other', sales: 3, revenue: 400, delivery: 45 },
  { name: 'Real Plaza Centro Cívico', kind: 'mall', sales: 3, revenue: 300, delivery: 10 },
  { name: 'Shalom', kind: 'shalom', sales: 1, revenue: 50, delivery: 0 },
]);
console.log('sale-place: OK');
