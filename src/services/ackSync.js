import prisma from '../lib/prisma.js';

/**
 * Estados de entrega de los mensajes salientes, sin perder ni retroceder acks.
 *
 * - WhatsApp Web devuelve el mensaje enviado antes de terminar de subir el adjunto:
 *   los primeros acks pueden llegar antes de que exista la fila. Se guardan un rato
 *   (`rememberAck`) y se aplican al crearla (`takeEarlyAck`).
 * - Los acks pueden llegar desordenados: el estado solo avanza (`isUpgrade`).
 * - Si un evento se pierde, `reconcileAcks` vuelve a leer el ack real desde el
 *   almacenamiento local de WhatsApp Web (no consulta a los servidores de WhatsApp).
 */
export const STATUS_RANK = { pending: 0, sent: 1, delivered: 2, read: 3 };

/** ¿Pasar de `from` a `to` es un avance? Estados desconocidos (p. ej. failed) no se tocan. */
export function isUpgrade(from, to) {
  if (!(from in STATUS_RANK) || !(to in STATUS_RANK)) return false;
  return STATUS_RANK[to] > STATUS_RANK[from];
}

/** Estados que pueden avanzar a `to` (para filtrar en la base). */
export const statusesBelow = (to) =>
  Object.keys(STATUS_RANK).filter((s) => isUpgrade(s, to));

/** El más avanzado de dos estados conocidos. */
export const maxStatus = (a, b) => (b && isUpgrade(a, b) ? b : a);

const EARLY_TTL_MS = 2 * 60 * 1000;
const EARLY_MAX = 500;
const early = new Map(); // `${businessId}|${waMessageId}` → { status, at }

/** Guarda un ack que llegó antes que su mensaje. */
export function rememberAck(businessId, waMessageId, status, now = Date.now()) {
  const key = `${businessId}|${waMessageId}`;
  const prev = early.get(key);
  early.set(key, { status: maxStatus(prev?.status ?? 'pending', status), at: now });
  if (early.size > EARLY_MAX) {
    for (const [k, v] of early) {
      if (early.size <= EARLY_MAX && now - v.at < EARLY_TTL_MS) break;
      early.delete(k);
    }
  }
}

/** Devuelve (y descarta) el ack temprano de un mensaje, si sigue vigente. */
export function takeEarlyAck(businessId, waMessageId, now = Date.now()) {
  const key = `${businessId}|${waMessageId}`;
  const hit = early.get(key);
  if (!hit) return null;
  early.delete(key);
  return now - hit.at < EARLY_TTL_MS ? hit.status : null;
}

const RECONCILE_HOURS = 48;
const RECONCILE_LIMIT = 50;

/**
 * Salientes recientes que todavía no figuran como leídos.
 * @param {string} businessUuid
 * @param {{ chatId?: string, hours?: number, limit?: number, now?: number }} [opts]
 */
export function findUnsettledOutgoing(
  businessUuid,
  { chatId, hours = RECONCILE_HOURS, limit = RECONCILE_LIMIT, now = Date.now() } = {},
) {
  return prisma.message.findMany({
    where: {
      businessId: businessUuid,
      ...(chatId && { chatId }),
      direction: 'out',
      waMessageId: { not: null },
      status: { in: statusesBelow('read') },
      timestamp: { gte: new Date(now - hours * 60 * 60 * 1000) },
    },
    orderBy: { timestamp: 'desc' },
    take: limit,
    select: { id: true, waMessageId: true, status: true },
  });
}

/**
 * Relee el ack de cada mensaje y aplica solo los avances. Dependencias inyectadas.
 * @param {{ id: string, waMessageId: string, status: string }[]} items
 * @param {object} deps
 * @param {(waMessageId: string) => Promise<string|null>} deps.fetchStatus estado actual en WhatsApp
 * @param {(item: object, status: string) => Promise<unknown>} deps.apply
 * @param {() => boolean} [deps.isActive]
 * @returns {Promise<{ total: number, updated: number }>}
 */
export async function reconcileAcks(items, { fetchStatus, apply, isActive = () => true }) {
  const result = { total: items.length, updated: 0 };
  for (const item of items) {
    if (!isActive()) break;
    const status = await fetchStatus(item.waMessageId).catch(() => null);
    if (status && isUpgrade(item.status, status)) {
      await apply(item, status);
      result.updated++;
    }
  }
  return result;
}
