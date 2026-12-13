import prisma from '../lib/prisma.js';
import whatsappManager from '../whatsapp/whatsappManager.js';
import { nextScheduledItem } from './recurrence.js';
import { DEFAULT_TZ } from './automationRules.js';
import { interruptedMessageWhere } from './scheduleRecovery.js';

const TICK_MS = 20_000;
const BATCH = 20;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5 * 60 * 1000;

// Errores transitorios: vale la pena reintentar más tarde
const RETRYABLE = new Set(['SESSION_NOT_FOUND', 'SESSION_NOT_CONNECTED']);

// Estados en los que la línea está arrancando: se espera sin gastar intentos
const STARTING = new Set(['initializing', 'connecting']);
// Tras reiniciar el servidor, las sesiones tardan en restaurarse
const STARTUP_GRACE_MS = 2 * 60 * 1000;

let timer = null;
let running = false;
let startedAt = 0;

/** ¿Conviene esperar al próximo tick en vez de intentar el envío? */
export function shouldWait(status, msSinceStart) {
  if (STARTING.has(status)) return true;
  return status === 'not_found' && msSinceStart < STARTUP_GRACE_MS;
}

/**
 * Cierra un item (enviado o fallado) y, si se repite, encola la próxima
 * ocurrencia en la misma transacción: nunca quedan dos pendientes de una serie.
 */
async function finish(item, data) {
  const next = nextScheduledItem(item, new Date(), DEFAULT_TZ);
  await prisma.$transaction([
    prisma.scheduledMessage.update({ where: { id: item.id }, data }),
    ...(next ? [prisma.scheduledMessage.create({ data: next })] : []),
  ]);
}

async function processDue() {
  if (running) return;
  running = true;
  try {
    const due = await prisma.scheduledMessage.findMany({
      where: { status: 'pending', sendAt: { lte: new Date() } },
      orderBy: { sendAt: 'asc' },
      take: BATCH,
      include: { business: { select: { businessId: true, active: true } } },
    });

    for (const item of due) {
      if (
        item.business.active &&
        shouldWait(whatsappManager.getSessionStatus(item.business.businessId), Date.now() - startedAt)
      ) {
        continue;
      }
      // Reclamar el item de forma atómica (evita doble envío si hay varias instancias)
      const claimed = await prisma.scheduledMessage.updateMany({
        where: { id: item.id, status: 'pending' },
        data: { status: 'processing', attempts: { increment: 1 } },
      });
      if (claimed.count === 0) continue;

      if (!item.business.active) {
        await prisma.scheduledMessage.update({
          where: { id: item.id },
          data: { status: 'cancelled', error: 'La sesión fue eliminada' },
        });
        continue;
      }

      try {
        await whatsappManager.sendMessage(item.business.businessId, item.to, item.body, {
          source: 'schedule',
        });
        await finish(item, { status: 'sent', sentAt: new Date(), error: null });
      } catch (err) {
        const attempts = item.attempts + 1;
        const retry = RETRYABLE.has(err.code) && attempts < MAX_ATTEMPTS;
        if (retry) {
          await prisma.scheduledMessage.update({
            where: { id: item.id },
            data: {
              status: 'pending',
              sendAt: new Date(Date.now() + RETRY_DELAY_MS),
              error: err.message,
            },
          });
        } else {
          // Una falla no corta la serie: la próxima ocurrencia se intenta igual
          await finish(item, { status: 'failed', error: err.message });
        }
      }
    }
  } catch (err) {
    console.error('❌ Error en scheduler:', err.message);
  } finally {
    running = false;
  }
}

/**
 * Items que quedaron "processing" por un reinicio: si el mensaje ya figura como
 * enviado se cierran como `sent` (no se reenvían); si no, vuelven a la cola
 * sin gastar el intento.
 */
async function recoverInterrupted() {
  const stuck = await prisma.scheduledMessage.findMany({ where: { status: 'processing' } });
  for (const item of stuck) {
    const sent = await prisma.message.findFirst({
      where: interruptedMessageWhere(item),
      orderBy: { timestamp: 'asc' },
      select: { timestamp: true },
    });
    if (sent) {
      await finish(item, { status: 'sent', sentAt: sent.timestamp, error: null });
    } else {
      await prisma.scheduledMessage.updateMany({
        where: { id: item.id, status: 'processing' },
        data: { status: 'pending', attempts: { decrement: 1 } },
      });
    }
  }
  if (stuck.length) console.log(`⏰ Scheduler: ${stuck.length} envío(s) interrumpido(s) revisado(s)`);
}

export function startScheduler() {
  if (timer) return;
  startedAt = Date.now();
  recoverInterrupted().catch((err) => console.error('❌ Scheduler (recuperar):', err.message));
  timer = setInterval(processDue, TICK_MS);
  console.log('⏰ Scheduler de mensajes programados activo');
}

export function stopScheduler() {
  clearInterval(timer);
  timer = null;
}
