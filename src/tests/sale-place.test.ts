import assert from 'node:assert/strict';
import { frequentSalePlaces, normalizeSaleLocation } from '../utils/sale-place';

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
console.log('sale-place: OK');
