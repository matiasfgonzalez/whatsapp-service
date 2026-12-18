import prisma from '../lib/prisma.js';
import bus from '../lib/events.js';
import {
  AUTOMATED_SOURCES,
  describeAuthor,
  describeChat,
  describeQuote,
  extractContent,
  isStorable,
  messageKeyId,
  outgoingStatus,
  previewOf,
  resolveBusiness,
  serializeId,
} from './messageStore.js';

/**
 * Importación de historial: mensajes que ya pasaron. A diferencia de los que llegan en
 * vivo (messageStore.saveWaMessage), no suman no leídos, no desarchivan, no despiertan al
 * bot ni a los webhooks, y se guardan en lote.
 */

// Lo enviado desde el panel se guarda con la hora de este servidor, no la de WhatsApp
const CLOCK_SLACK_MS = 5 * 60 * 1000;

const directionOf = (msg) => (msg.fromMe ? 'out' : 'in');
// El mismo mensaje puede estar guardado con otro "remote" (@lid o número): se compara la parte fija
const identity = (direction, waMessageId) => `${direction}:${messageKeyId(waMessageId) ?? waMessageId}`;
const timeOf = (msg) => new Date(msg.timestamp * 1000);

/** WhatsApp usa -1 para “marcado como no leído” a mano. */
export const normalizeUnread = (n) => (n === -1 ? 1 : Math.max(0, Number(n) || 0));

/** Descarta lo que no se guarda y los repetidos; ordena del más viejo al más nuevo. */
export function historyItems(messages) {
  const items = new Map();
  for (const msg of messages) {
    const waMessageId = serializeId(msg?.id);
    if (!waMessageId || !msg.timestamp || !isStorable(msg)) continue;
    const direction = directionOf(msg);
    items.set(identity(direction, waMessageId), { msg, waMessageId, direction, timestamp: timeOf(msg) });
  }
  return [...items.values()].sort((a, b) => a.timestamp - b.timestamp);
}

/** Separa lo que falta guardar de lo ya guardado. */
export function splitKnown(items, stored) {
  const known = new Map(stored.map((s) => [identity(s.direction, s.waMessageId), s]));
  const fresh = [];
  const existing = [];
  for (const item of items) {
    const match = known.get(identity(item.direction, item.waMessageId));
    if (match) existing.push({ item, stored: match });
    else fresh.push(item);
  }
  return { fresh, existing };
}

/**
 * Cambios en la conversación tras importar.
 * @param {object} p
 * @param {{ lastMessageAt: Date|null }} p.chat
 * @param {{ timestamp: Date }|undefined} p.newest último mensaje importado
 * @param {string} p.preview su vista previa
 * @param {object[]} p.fresh mensajes recién guardados
 * @param {number|null} p.waUnread no leídos según WhatsApp (null = no se sabe)
 * @param {boolean} p.answeredByBot lo último fue una respuesta automática
 */
export function chatPatch({ chat, newest, preview, fresh, waUnread, answeredByBot }) {
  const patch = {};
  const before = chat.lastMessageAt?.getTime() ?? 0;
  if (newest && newest.timestamp.getTime() >= before) {
    patch.lastMessageAt = newest.timestamp;
    patch.lastMessage = preview;
  }
  const missed = fresh.filter((i) => i.direction === 'in' && i.timestamp.getTime() > before).length;
  // Como un mensaje en vivo: si el cliente escribió, sale de archivadas y de pospuestas
  if (missed) Object.assign(patch, { archived: false, snoozedUntil: null });
  // Como una respuesta en vivo: si lo último es algo que se contestó desde el teléfono, ya no espera nada
  const repliedFromPhone =
    !answeredByBot && newest?.direction === 'out' && newest.timestamp.getTime() > before && fresh.includes(newest);
  if (repliedFromPhone) {
    return { ...patch, unreadCount: 0, markedUnread: false, snoozedUntil: null };
  }
  // Cuando responde el bot, WhatsApp da el chat por leído, pero el cliente sigue esperando a una persona
  if (answeredByBot) {
    if (missed) patch.unreadCount = { increment: missed };
  } else if (waUnread !== null) {
    patch.unreadCount = waUnread;
  }
  return patch;
}

const lastIsAutomated = async (chatId) => {
  const last = await prisma.message.findFirst({
    where: { chatId },
    orderBy: { timestamp: 'desc' },
    select: { direction: true, source: true },
  });
  return last?.direction === 'out' && AUTOMATED_SOURCES.has(last.source);
};

/**
 * Guarda mensajes pasados de una conversación.
 * @param {string} businessId
 * @param {string} waChatId id ya traducido a número si corresponde
 * @param {object[]} messages mensajes de whatsapp-web.js
 * @param {{ resolveChatId?: Function, unread?: number|null }} [opts] `unread`: no leídos en WhatsApp
 * @returns {Promise<{ imported: number }>}
 */
export async function importHistory(businessId, waChatId, messages, { resolveChatId, unread = null } = {}) {
  const items = historyItems(messages);
  const business = await resolveBusiness(businessId);
  if (!business || !items.length) return { imported: 0 };
  const waUnread = unread === null ? null : normalizeUnread(unread);
  const newest = items.at(-1);

  const where = { businessId_waChatId: { businessId: business.id, waChatId } };
  const found = await prisma.chat.findUnique({ where });
  const stored = await prisma.message.findMany({
    where: {
      businessId: business.id,
      OR: [
        { waMessageId: { in: items.map((i) => i.waMessageId) } },
        ...(found
          ? [
              {
                chatId: found.id,
                waMessageId: { not: null },
                timestamp: {
                  gte: new Date(items[0].timestamp.getTime() - CLOCK_SLACK_MS),
                  lte: new Date(newest.timestamp.getTime() + CLOCK_SLACK_MS),
                },
              },
            ]
          : []),
      ],
    },
    select: { id: true, waMessageId: true, direction: true, body: true, authorName: true, authorPhone: true },
  });
  const { fresh, existing } = splitKnown(items, stored);

  // En grupos, un contacto escribe muchas veces: se consulta una sola
  const authors = new Map();
  const authorOf = (msg) => {
    const key = msg.fromMe ? '' : serializeId(msg.author) || '';
    if (!authors.has(key)) authors.set(key, describeAuthor(msg, waChatId, resolveChatId));
    return authors.get(key);
  };
  const newestAuthor = await authorOf(newest.msg);
  const content = extractContent(newest.msg);
  const text = previewOf(content.body, newest.msg.type, {
    duration: content.mediaDuration,
    filename: content.mediaName,
  });
  const preview = newestAuthor.authorName ? previewOf(`${newestAuthor.authorName}: ${text}`, 'chat') : text;

  // Para el nombre sirve un mensaje recibido: en los propios, el contacto es uno mismo
  const info = await describeChat((items.findLast((i) => i.direction === 'in') ?? newest).msg, waChatId);
  const chat =
    found ??
    (await prisma.chat.upsert({
      where,
      create: {
        businessId: business.id,
        waChatId,
        ...info,
        lastMessageAt: newest.timestamp,
        lastMessage: preview,
        unreadCount: waUnread ?? 0,
      },
      update: {},
    }));

  // Una cita puede apuntar a otro mensaje del mismo lote, que todavía no está en la base
  const inBatch = new Map(items.map((i) => [messageKeyId(i.waMessageId), i]));
  const findQuoted = async (key) => {
    const item = inBatch.get(key);
    return item && { direction: item.direction, ...(await authorOf(item.msg)) };
  };

  const rows = [];
  for (const { msg, waMessageId, direction, timestamp } of fresh) {
    rows.push({
      businessId: business.id,
      chatId: chat.id,
      waMessageId,
      direction,
      ...extractContent(msg),
      type: msg.type || 'chat',
      hasMedia: !!msg.hasMedia,
      status: direction === 'in' ? 'received' : outgoingStatus(businessId, waMessageId, msg.ack, true),
      source: direction === 'in' ? null : 'phone',
      ...(await authorOf(msg)),
      ...(await describeQuote(msg, chat.id, findQuoted)),
      timestamp,
    });
  }
  const { count } = rows.length
    ? await prisma.message.createMany({ data: rows, skipDuplicates: true })
    : { count: 0 };

  // Completar lo guardado por versiones que no leían el texto de algunos tipos o el autor
  for (const { item, stored: old } of existing) {
    const { body } = extractContent(item.msg);
    const author = old.authorName ? null : await authorOf(item.msg);
    const data = { ...(!old.body && body && { body }), ...(author?.authorName && author) };
    if (Object.keys(data).length) await prisma.message.update({ where: { id: old.id }, data });
  }

  const patch = found
    ? {
        ...(info.name && { name: info.name }),
        ...(info.phone && { phone: info.phone }),
        ...chatPatch({ chat, newest, preview, fresh, waUnread, answeredByBot: await lastIsAutomated(chat.id) }),
      }
    : {};
  const updated = Object.keys(patch).length
    ? await prisma.chat.update({ where: { id: chat.id }, data: patch })
    : chat;
  bus.publish('chat.updated', businessId, { chat: updated, userId: business.userId });
  return { imported: count };
}

/**
 * Se leyó en el teléfono, todo o hasta cierto punto: baja lo pendiente en el panel. Si lo último fue una
 * respuesta automática no cuenta: el envío del bot también marca el chat como leído.
 */
export async function markReadFromPhone(businessId, waChatId, unread = 0, { keepMarked = false } = {}) {
  const business = await resolveBusiness(businessId);
  if (!business) return false;
  const chat = await prisma.chat.findUnique({
    where: { businessId_waChatId: { businessId: business.id, waChatId } },
    select: { id: true, unreadCount: true, markedUnread: true },
  });
  if (!chat || chat.unreadCount <= unread || (keepMarked && chat.markedUnread)) return false;
  if (await lastIsAutomated(chat.id)) return false;
  const updated = await prisma.chat.update({
    where: { id: chat.id },
    data: { unreadCount: unread, ...(unread === 0 && { markedUnread: false, snoozedUntil: null }) },
  });
  bus.publish('chat.updated', businessId, { chat: updated, userId: business.userId });
  return true;
}
