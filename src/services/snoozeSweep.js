import prisma from '../lib/prisma.js';
import bus from '../lib/events.js';

/** Cada cuánto se revisan las posposiciones vencidas. */
const TICK_MS = 30_000;
let timer = null;

/**
 * Despierta las conversaciones cuya posposición venció: borra la marca y avisa al
 * panel (`chat.snooze_ended`) para que vuelvan a "Esperando" en vivo y se note.
 * Devuelve cuántas despertó. El filtro de "Esperando" ya las incluye apenas vencen:
 * esto sólo ordena la base y dispara el aviso.
 */
export async function wakeSnoozed({ db = prisma, now = new Date(), publish = bus.publish.bind(bus) } = {}) {
  const due = await db.chat.findMany({
    where: { snoozedUntil: { lte: now } },
    select: { id: true, name: true, phone: true, business: { select: { businessId: true, userId: true } } },
    take: 200,
  });
  if (!due.length) return 0;
  await db.chat.updateMany({
    where: { id: { in: due.map((c) => c.id) }, snoozedUntil: { lte: now } },
    data: { snoozedUntil: null },
  });
  for (const { business, ...chat } of due) {
    publish('chat.snooze_ended', business.businessId, { chat, userId: business.userId });
  }
  return due.length;
}

export function startSnoozeSweep() {
  if (timer) return;
  const run = () => wakeSnoozed().catch((err) => console.error('❌ Posposiciones:', err.message));
  run();
  timer = setInterval(run, TICK_MS);
  timer.unref?.();
}

export function stopSnoozeSweep() {
  clearInterval(timer);
  timer = null;
}
