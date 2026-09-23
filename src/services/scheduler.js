import prisma from '../lib/prisma.js';
import whatsappManager from '../whatsapp/whatsappManager.js';

const TICK_MS = 20_000;
const BATCH = 20;
const MAX_ATTEMPTS = 3;
const RETRY_DELAY_MS = 5 * 60 * 1000;

// Errores transitorios: vale la pena reintentar más tarde
const RETRYABLE = new Set(['SESSION_NOT_FOUND', 'SESSION_NOT_CONNECTED']);

let timer = null;
let running = false;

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
        await prisma.scheduledMessage.update({
          where: { id: item.id },
          data: { status: 'sent', sentAt: new Date(), error: null },
        });
      } catch (err) {
        const attempts = item.attempts + 1;
        const retry = RETRYABLE.has(err.code) && attempts < MAX_ATTEMPTS;
        await prisma.scheduledMessage.update({
          where: { id: item.id },
          data: retry
            ? {
                status: 'pending',
                sendAt: new Date(Date.now() + RETRY_DELAY_MS),
                error: err.message,
              }
            : { status: 'failed', error: err.message },
        });
      }
    }
  } catch (err) {
    console.error('❌ Error en scheduler:', err.message);
  } finally {
    running = false;
  }
}

export function startScheduler() {
  if (timer) return;
  // Items que quedaron "processing" por un reinicio vuelven a la cola
  prisma.scheduledMessage
    .updateMany({ where: { status: 'processing' }, data: { status: 'pending' } })
    .catch(() => {});
  timer = setInterval(processDue, TICK_MS);
  console.log('⏰ Scheduler de mensajes programados activo');
}

export function stopScheduler() {
  clearInterval(timer);
  timer = null;
}
