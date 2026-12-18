import prisma from '../lib/prisma.js';
import bus from '../lib/events.js';
import { createKeyedQueue } from '../lib/keyedQueue.js';
import { findByWaId, messageKeyId, previewOf, REVOKED_PREVIEW } from './messageStore.js';
import { publishUpdated } from './reactions.js';

/**
 * Mensajes que cambian después de enviados: editados (WhatsApp deja editar el texto
 * durante 15 minutos) y eliminados para todos.
 */

const SELECT = {
  id: true,
  chatId: true,
  body: true,
  type: true,
  timestamp: true,
  editedAt: true,
  revokedAt: true,
  authorName: true,
  mediaDuration: true,
  mediaName: true,
};

const queue = createKeyedQueue();
const run = (businessId, waMessageId, fn) =>
  queue.run(`${businessId}:${messageKeyId(waMessageId) ?? waMessageId}`, fn);

/** Si es el último mensaje del chat, la vista previa de la lista también cambia */
async function refreshPreview(businessId, business, message, text) {
  const chat = await prisma.chat.findUnique({ where: { id: message.chatId } });
  if (!chat?.lastMessageAt || chat.lastMessageAt.getTime() !== message.timestamp.getTime()) return;
  const preview = chat.isGroup && message.authorName ? previewOf(`${message.authorName}: ${text}`, 'chat') : text;
  if (chat.lastMessage === preview) return;
  const updated = await prisma.chat.update({ where: { id: chat.id }, data: { lastMessage: preview } });
  bus.publish('chat.updated', businessId, { chat: updated, userId: business.userId });
}

/**
 * Texto nuevo de un mensaje editado. Devuelve true si cambió algo, null si el mensaje
 * no está guardado.
 */
export function applyEdit(businessId, waMessageId, newBody, at = new Date()) {
  return run(businessId, waMessageId, async () => {
    const found = await findByWaId(businessId, waMessageId, SELECT);
    if (!found) return null;
    const { business, message } = found;
    if (message.revokedAt || typeof newBody !== 'string' || message.body === newBody) return false;
    // Las ediciones llegan desordenadas a veces: una más vieja no pisa a la guardada
    if (message.editedAt && message.editedAt > at) return false;
    await prisma.message.update({ where: { id: message.id }, data: { body: newBody, editedAt: at } });
    await publishUpdated(businessId, business, message, { kind: 'edit' });
    await refreshPreview(
      businessId,
      business,
      message,
      previewOf(newBody, message.type, { duration: message.mediaDuration, filename: message.mediaName }),
    );
    return true;
  });
}

/**
 * Mensaje eliminado para todos. El contenido queda en la base (no se pierde), pero la
 * API y el panel dejan de mostrarlo. Devuelve true si cambió algo, null si no está guardado.
 */
export function applyRevoke(businessId, waMessageId, at = new Date()) {
  return run(businessId, waMessageId, async () => {
    const found = await findByWaId(businessId, waMessageId, SELECT);
    if (!found) return null;
    const { business, message } = found;
    if (message.revokedAt) return false;
    await prisma.message.update({ where: { id: message.id }, data: { revokedAt: at } });
    await publishUpdated(businessId, business, message, { kind: 'revoke' });
    await refreshPreview(businessId, business, message, REVOKED_PREVIEW);
    return true;
  });
}

/** Hora de una edición informada por WhatsApp (ms), o ahora */
export const editTime = (ms) => {
  const n = Number(ms);
  return Number.isFinite(n) && n > 1e12 ? new Date(n) : new Date();
};
