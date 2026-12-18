import prisma from '../lib/prisma.js';
import bus from '../lib/events.js';
import { createKeyedQueue } from '../lib/keyedQueue.js';
import { findByWaId, messageKeyId, publicMessage, resolveBusiness, serializeId } from './messageStore.js';

/**
 * Reacciones con emoji a los mensajes (👍 ❤️ 😂 …). Se guardan las de todos: las del
 * contacto, las de los integrantes de un grupo y las nuestras desde el teléfono.
 * Una persona tiene a lo sumo una reacción por mensaje; reaccionar con "" la quita.
 */

/** Quien reaccionó desde nuestra línea */
export const ME = 'me';

// Horas de WhatsApp en segundos o en milisegundos (según el camino por el que llegan)
const toDate = (t) => {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return new Date();
  return new Date(n > 1e12 ? n : n * 1000);
};

/** ¿La clave de un mensaje ("true_…") es de uno nuestro? */
const keyFromMe = (key) => {
  if (key && typeof key === 'object' && typeof key.fromMe === 'boolean') return key.fromMe;
  return serializeId(key)?.startsWith('true_') ?? false;
};

/**
 * Lleva una reacción de whatsapp-web.js (evento `message_reaction` o `getReactions`) a
 * { parentId, sender, fromMe, emoji, timestamp }. Devuelve null si no se puede ubicar.
 */
export function normalizeReaction(r) {
  const parentId = serializeId(r?.msgId ?? r?.parentMsgKey);
  if (!parentId) return null;
  const fromMe = keyFromMe(r.id ?? r.msgKey);
  const senderId = serializeId(r.senderId ?? r.senderUserJid);
  if (!fromMe && !senderId) return null;
  return {
    parentId,
    sender: fromMe ? ME : senderId,
    fromMe,
    emoji: typeof (r.reaction ?? r.reactionText) === 'string' ? (r.reaction ?? r.reactionText) : '',
    timestamp: toDate(r.timestamp),
  };
}

/**
 * Qué cambiar para dejar las reacciones guardadas (`stored`) como las que informa
 * WhatsApp (`current`, la lista completa de un mensaje).
 */
export function diffReactions(stored, current) {
  const now = new Map(current.filter((r) => r.emoji).map((r) => [r.sender, r]));
  const upsert = [...now.values()].filter((r) => {
    const s = stored.find((x) => x.sender === r.sender);
    return !s || s.emoji !== r.emoji;
  });
  const remove = stored.filter((s) => !now.has(s.sender)).map((s) => s.sender);
  return { upsert, remove };
}

/** Lo que el panel muestra de una reacción */
export const REACTION_SELECT = {
  select: { emoji: true, sender: true, senderName: true, timestamp: true },
  orderBy: { timestamp: 'asc' },
};

/** Forma pública: no expone el id interno de WhatsApp de quien reaccionó, sólo su número */
export const publicReaction = (r) => ({
  emoji: r.emoji,
  fromMe: r.sender === ME,
  senderName: r.senderName ?? null,
  senderPhone: r.sender?.endsWith('@c.us') ? r.sender.split('@')[0] : null,
  timestamp: r.timestamp,
});

/**
 * Forma pública de un mensaje leído con `include: { reactions }`: reacciones sin ids
 * internos y, si se eliminó para todos, sin su contenido.
 */
export const withReactions = (m) =>
  m && publicMessage({ ...m, reactions: (m.reactions ?? []).map(publicReaction) });

const findParent = (businessId, parentId) => findByWaId(businessId, parentId);

/**
 * Avisa en vivo que un mensaje cambió (con sus reacciones, en forma pública).
 * `change` dice qué cambió, para los webhooks: { kind: 'reaction', reaction? } |
 * { kind: 'edit' } | { kind: 'revoke' }.
 */
export async function publishUpdated(businessId, business, message, change) {
  const fresh = await prisma.message.findUnique({
    where: { id: message.id },
    include: {
      reactions: REACTION_SELECT,
      chat: { select: { id: true, waChatId: true, name: true, phone: true, isGroup: true } },
    },
  });
  if (!fresh) return;
  const { chat, ...rest } = fresh;
  bus.publish('message.updated', businessId, {
    message: withReactions(rest),
    chatId: message.chatId,
    chat,
    change,
    userId: business.userId,
  });
}

// De a una por mensaje: dos reacciones juntas no se pisan
const queue = createKeyedQueue();

/**
 * Aplica una reacción que llegó en vivo. `describe(sender)` completa el nombre de quien
 * reaccionó (sólo se pide si cambia algo). Devuelve true si cambió algo y null si el
 * mensaje todavía no está guardado.
 */
export function applyReaction(businessId, reaction, { describe } = {}) {
  return queue.run(`${businessId}:${messageKeyId(reaction.parentId) ?? reaction.parentId}`, async () => {
    const found = await findParent(businessId, reaction.parentId);
    if (!found) return null;
    const { business, message } = found;
    const where = { messageId_sender: { messageId: message.id, sender: reaction.sender } };
    const stored = await prisma.messageReaction.findUnique({ where });
    // Los eventos pueden llegar desordenados: una más vieja no pisa a la guardada
    if (stored && stored.timestamp > reaction.timestamp) return false;

    let senderName = stored?.senderName ?? null;
    if (!reaction.emoji) {
      if (!stored) return false;
      await prisma.messageReaction.delete({ where });
    } else {
      if (stored?.emoji === reaction.emoji) return false;
      senderName = reaction.fromMe ? null : ((await describe?.(reaction.sender)) ?? senderName);
      const data = { emoji: reaction.emoji, senderName, timestamp: reaction.timestamp };
      await prisma.messageReaction.upsert({
        where,
        create: { messageId: message.id, sender: reaction.sender, ...data },
        update: data,
      });
    }
    await publishUpdated(businessId, business, message, {
      kind: 'reaction',
      reaction: {
        ...publicReaction({ ...reaction, senderName }),
        removed: !reaction.emoji,
      },
    });
    return true;
  });
}

/**
 * Deja las reacciones de un mensaje como las informa WhatsApp (lista completa).
 * Se usa al conectar, para lo que cambió con el servicio apagado. Devuelve true si cambió algo.
 */
export function replaceReactions(businessId, parentId, current, { describe } = {}) {
  return queue.run(`${businessId}:${messageKeyId(parentId) ?? parentId}`, async () => {
    const found = await findParent(businessId, parentId);
    if (!found) return false;
    const { business, message } = found;
    const stored = await prisma.messageReaction.findMany({ where: { messageId: message.id } });
    const { upsert, remove } = diffReactions(stored, current);
    if (!upsert.length && !remove.length) return false;

    if (remove.length) {
      await prisma.messageReaction.deleteMany({ where: { messageId: message.id, sender: { in: remove } } });
    }
    for (const r of upsert) {
      const prev = stored.find((s) => s.sender === r.sender);
      const senderName = r.fromMe ? null : ((await describe?.(r.sender)) ?? prev?.senderName ?? null);
      const data = { emoji: r.emoji, senderName, timestamp: r.timestamp };
      await prisma.messageReaction.upsert({
        where: { messageId_sender: { messageId: message.id, sender: r.sender } },
        create: { messageId: message.id, sender: r.sender, ...data },
        update: data,
      });
    }
    // Varias juntas (al conectar): el webhook recibe la lista completa, sin una en particular
    await publishUpdated(businessId, business, message, { kind: 'reaction', reaction: null });
    return true;
  });
}

/** Mensajes con reacciones guardadas, para revisar si WhatsApp todavía las tiene */
export async function messagesWithReactions(businessId, { limit = 300 } = {}) {
  const business = await resolveBusiness(businessId);
  if (!business) return [];
  const rows = await prisma.message.findMany({
    where: { businessId: business.id, reactions: { some: {} }, waMessageId: { not: null } },
    orderBy: { timestamp: 'desc' },
    take: limit,
    select: { waMessageId: true },
  });
  return rows.map((r) => r.waMessageId);
}

/** De estos ids de WhatsApp, cuáles están guardados (una sola consulta) */
export async function storedMessageIds(businessId, waMessageIds) {
  const business = await resolveBusiness(businessId);
  if (!business || !waMessageIds.length) return new Set();
  const rows = await prisma.message.findMany({
    where: { businessId: business.id, waMessageId: { in: waMessageIds } },
    select: { waMessageId: true },
  });
  return new Set(rows.map((r) => r.waMessageId));
}
