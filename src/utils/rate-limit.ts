import { isIP } from 'node:net';
import { HttpException, HttpStatus } from '@nestjs/common';

/**
 * Límite de peticiones por ventana para las rutas públicas que escriben datos.
 * Vive en memoria con un tope fijo de claves: basta para una sola instancia y se
 * reinicia al desplegar. Los intentos de acceso al panel siguen en la base de datos.
 */
type Entry = { count: number; resetAt: number };
const MAX_KEYS = 20_000;
const entries = new Map<string, Entry>();

function makeRoom(now: number) {
  if (entries.size < MAX_KEYS) return;
  for (const [key, entry] of entries) if (entry.resetAt <= now) entries.delete(key);
  // Si todo sigue vigente, se olvidan las claves más antiguas (Map conserva el orden).
  for (const key of entries.keys()) {
    if (entries.size < MAX_KEYS) break;
    entries.delete(key);
  }
}

/** Devuelve false si la clave ya agotó su límite. Sin clave (IP desconocida) no se limita. */
export function allowRequest(scope: string, key: string, limit: number, windowMs: number, now = Date.now()) {
  if (!key) return true;
  const id = `${scope}:${key}`;
  const entry = entries.get(id);
  if (!entry || entry.resetAt <= now) {
    entries.delete(id);
    makeRoom(now);
    entries.set(id, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

export function limitRequest(scope: string, key: string, limit: number, windowMs: number, message: string) {
  if (!allowRequest(scope, key, limit, windowMs)) throw new HttpException(message, HttpStatus.TOO_MANY_REQUESTS);
}

type ClientRequest = { ip?: string; socket?: { remoteAddress?: string }; headers?: Record<string, string | string[] | undefined> };

/**
 * IP del visitante. En Render todo entra por Cloudflare, que fija cf-connecting-ip y pisa lo que
 * mande el cliente; la IP del socket sería la del proxy, igual para todos. Fuera de Render esa
 * cabecera no es fiable y se usa el socket. Las IPv6 se agrupan por /64 (una misma conexión).
 */
export function visitorIp(req: ClientRequest | undefined) {
  const header = req?.headers?.['cf-connecting-ip'];
  const ip = process.env.RENDER
    ? String(Array.isArray(header) ? header[0] : header || '').trim()
    : String(req?.ip || req?.socket?.remoteAddress || '');
  const version = isIP(ip);
  if (version === 4) return ip;
  if (version !== 6) return '';
  if (ip.toLowerCase().startsWith('::ffff:') && isIP(ip.slice(7)) === 4) return ip.slice(7);
  const [head, tail] = ip.toLowerCase().split('::');
  const start = head ? head.split(':') : [];
  const end = tail ? tail.split(':') : [];
  const full = tail === undefined ? start : [...start, ...Array(Math.max(0, 8 - start.length - end.length)).fill('0'), ...end];
  return full.slice(0, 4).map((part) => part.replace(/^0+(?=.)/, '')).join(':');
}

export function resetRateLimitsForTests() {
  entries.clear();
}
