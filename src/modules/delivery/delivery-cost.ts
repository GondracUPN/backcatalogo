import { BadRequestException } from '@nestjs/common';
import { locationKey } from './location-matching';

/**
 * Costo de la entrega de Macsomenos en cada centro comercial, en soles. Es lo que se cobra:
 * el navegador solo manda el nombre del lugar. Mantener igual que MALL_RATES en
 * frontend/lib/delivery-options.ts (delivery-cost.test.ts compara las dos listas).
 */
export const MALL_RATES = [
  { name: 'Real Plaza Centro Cívico', cost: 10 },
  { name: 'Plaza Lima Sur', cost: 20 },
  { name: 'Mall del Sur', cost: 25 },
  { name: 'Mallplaza Angamos', cost: 25 },
  { name: 'Real Plaza Primavera', cost: 30 },
  { name: 'Jockey Plaza', cost: 40 },
  { name: 'Larcomar', cost: 40 },
  { name: 'La Rambla San Borja', cost: 60 },
] as const;

// Formas cortas con las que ya se anotaron ventas. Solo las inequívocas: «San Borja» es un distrito, no La Rambla.
const MALL_ALIASES: Record<string, string> = {
  'centro civico': 'Real Plaza Centro Cívico',
  jockey: 'Jockey Plaza',
  'la rambla': 'La Rambla San Borja',
  'rambla san borja': 'La Rambla San Borja',
};

/** Centro comercial con tarifa al que corresponde un lugar escrito a mano, o undefined. */
export function mallForPlace(place: unknown) {
  const key = locationKey(place);
  return MALL_RATES.find((mall) => mall.name === MALL_ALIASES[key] || locationKey(mall.name) === key);
}

/**
 * Nombre que se guarda en la solicitud. La opción interna «punto_medio» se ofrece al cliente como
 * dos: centro comercial o domicilio.
 */
export function requestDeliveryName(option: { code: string; name: string }, place: string | null | undefined) {
  if (option.code !== 'punto_medio' || !place) return option.name;
  const key = locationKey(place);
  if (key === locationKey('Entrega a domicilio')) return 'Entrega a domicilio';
  return MALL_RATES.some((mall) => locationKey(mall.name) === key) ? 'Entrega en centro comercial' : option.name;
}

/** Costo de una solicitud. 0 en una entrega que no es recojo significa «por calcular». */
export function requestDeliveryCost(option: { code: string; cost: string | number }, place: string | null | undefined) {
  const configured = Number(option.cost) || 0;
  if (configured > 0) return configured;
  if (option.code !== 'punto_medio' || !place) return 0;
  const key = locationKey(place);
  return MALL_RATES.find((mall) => locationKey(mall.name) === key)?.cost ?? 0;
}

/** Entrega cobrada en una venta: vacío = sin entrega (null); nunca forma parte del precio. */
export function saleDeliveryCost(value: unknown): number | null {
  if (value === undefined || value === null || value === '') return null;
  const cost = Number(value);
  if (typeof value === 'boolean' || !Number.isFinite(cost) || cost < 0 || cost > 100000) {
    throw new BadRequestException('Costo de entrega inválido');
  }
  return Math.round(cost * 100) / 100;
}
