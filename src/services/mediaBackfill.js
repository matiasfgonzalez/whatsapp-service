import prisma from '../lib/prisma.js';
import { EAGER_TYPES } from './mediaStore.js';

/**
 * Recuperación de adjuntos que no se pudieron bajar al llegar (línea caída,
 * reinicio, o un cambio de WhatsApp Web que rompió la descarga). Al conectar una
 * línea se reintentan, de a uno y con pausa, las fotos, stickers y audios
 * recientes que no tienen archivo. Lo que WhatsApp ya no tiene se saltea.
 *
 * MEDIA_BACKFILL_DAYS: cuántos días hacia atrás (por defecto 14; 0 lo desactiva).
 */
export const BACKFILL_DAYS = Number(process.env.MEDIA_BACKFILL_DAYS ?? 14);
const BACKFILL_LIMIT = 200;
const BACKFILL_DELAY_MS = 1500;

/** Mensajes recientes de la línea con adjunto liviano y sin archivo, del más nuevo al más viejo. */
export function findMissingMedia(businessUuid, { days = BACKFILL_DAYS, limit = BACKFILL_LIMIT, now = Date.now() } = {}) {
  return prisma.message.findMany({
    where: {
      businessId: businessUuid,
      hasMedia: true,
      mediaFile: null,
      waMessageId: { not: null },
      type: { in: [...EAGER_TYPES] },
      timestamp: { gte: new Date(now - days * 24 * 60 * 60 * 1000) },
    },
    orderBy: { timestamp: 'desc' },
    take: limit,
  });
}

/**
 * Recorre `items` en serie. Dependencias inyectadas para poder probarlo sin WhatsApp.
 * @param {object[]} items mensajes a recuperar
 * @param {object} deps
 * @param {(waMessageId: string) => Promise<object|null>} deps.fetchWaMessage
 * @param {(message: object, waMsg: object) => Promise<unknown>} deps.download
 * @param {() => boolean} [deps.isActive] se corta si la línea se desconecta
 * @param {number} [deps.delayMs]
 * @returns {Promise<{ total: number, ok: number, gone: number, failed: number }>}
 */
export async function backfillMedia(items, { fetchWaMessage, download, isActive = () => true, delayMs = BACKFILL_DELAY_MS }) {
  const result = { total: items.length, ok: 0, gone: 0, failed: 0 };
  for (const [i, message] of items.entries()) {
    if (!isActive()) break;
    try {
      const waMsg = await fetchWaMessage(message.waMessageId);
      if (!waMsg) {
        result.gone++;
      } else {
        await download(message, waMsg);
        result.ok++;
      }
    } catch (err) {
      if (err?.code === 'MEDIA_UNAVAILABLE') result.gone++;
      else result.failed++;
    }
    if (delayMs && i < items.length - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  return result;
}
