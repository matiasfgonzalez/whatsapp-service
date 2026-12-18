import prisma from '../lib/prisma.js';
import { createKeyedQueue } from '../lib/keyedQueue.js';
import bus from '../lib/events.js';
import { MEDIA_LABEL } from './mediaStore.js';
import { maxStatus, rememberAck, statusesBelow, takeEarlyAck } from './ackSync.js';

// Tipos de mensaje de sistema que no se muestran en el inbox
export const IGNORED_TYPES = new Set([
  'e2e_notification',
  'notification_template',
  'notification',
  'gp2',
  'protocol',
  'call_log',
  'ciphertext',
  'broadcast_notification',
  // Encabezado de un grupo de fotos: cada foto llega además como su propio mensaje
  'album',
]);

/** Filtro para listados: deja afuera filas de esos tipos guardadas antes de ignorarlos. */
export const VISIBLE_TYPE = { notIn: [...IGNORED_TYPES] };

/** ¿Es un mensaje de una conversación, y no un aviso del sistema o un estado? */
export const isStorable = (msg) => !IGNORED_TYPES.has(msg.type) && !msg.isStatus;

// ACK de whatsapp-web.js → estado legible
const ACK_STATUS = {
  '-1': 'failed',
  0: 'pending',
  1: 'sent',
  2: 'delivered',
  3: 'read',
  4: 'read',
};

export const ackToStatus = (ack) => ACK_STATUS[ack] || 'sent';

/**
 * Id serializado de un mensaje o chat de whatsapp-web.js.
 * WhatsApp Web 2.3000.104x renombró `_serialized` a `$1` en las claves de mensaje;
 * se toleran ambas formas y, como último recurso, se arma "fromMe_remote_id".
 */
export function serializeId(value) {
  if (!value) return null;
  if (typeof value === 'string') return value;
  if (value._serialized) return value._serialized;
  if (value.$1) return value.$1;
  if (value.id && value.remote) {
    return `${value.fromMe ? 'true' : 'false'}_${serializeId(value.remote)}_${value.id}`;
  }
  if (value.user && value.server) return `${value.user}@${value.server}`;
  return null;
}

// ── Cache businessId (humano) → { id, userId } ───────────────
const businessCache = new Map();

/**
 * Resuelve el registro Business a partir del businessId humano.
 * Cachea el resultado porque se consulta en cada mensaje.
 */
export async function resolveBusiness(businessId, db = prisma) {
  if (businessCache.has(businessId)) return businessCache.get(businessId);
  const business = await db.business.findUnique({
    where: { businessId },
    select: {
      id: true,
      userId: true,
      businessId: true,
      automationsEnabled: true,
      humanTakeoverMinutes: true,
    },
  });
  if (business) businessCache.set(businessId, business);
  return business;
}

export function invalidateBusinessCache(businessId) {
  businessCache.delete(businessId);
}

const formatDuration = (secs) =>
  `${Math.floor(secs / 60)}:${String(Math.floor(secs % 60)).padStart(2, '0')}`;

/**
 * Texto corto para la lista de chats: "Foto: caption", "Nota de voz 0:12", etc.
 */
export const REVOKED_PREVIEW = 'Se eliminó este mensaje';

export const previewOf = (body, type, { duration, filename } = {}) => {
  if (type === 'revoked') return REVOKED_PREVIEW;
  const label = MEDIA_LABEL[type];
  let text = body?.trim() || '';
  if (type === 'vcard' || type === 'multi_vcard') {
    const name = /^FN[^:]*:(.+)$/m.exec(text)?.[1]?.trim();
    text = `${label}${name ? `: ${name}` : ''}`;
  } else if (label) {
    const detail = duration
      ? ` ${formatDuration(duration)}`
      : filename
        ? `: ${filename}`
        : '';
    text = text ? `${label}: ${text}` : `${label}${detail}`;
  }
  text ||= 'Mensaje no compatible';
  return text.length > 120 ? `${text.slice(0, 117)}...` : text;
};

/**
 * Datos del mensaje citado (respuestas). Se toman de los datos crudos de
 * WhatsApp Web sin llamadas extra; si el citado está guardado en el chat se
 * usa para saber quién lo escribió.
 * @param {object} msg Message de whatsapp-web.js
 * @param {string|null} chatId id interno del chat (para buscar el citado)
 */
export async function describeQuote(msg, chatId, findQuoted = async () => undefined) {
  const data = msg?._data || {};
  const quoted = data.quotedMsg;
  const quotedKey = typeof data.quotedStanzaID === 'string' ? data.quotedStanzaID : null;
  if (!quoted && !quotedKey) return {};

  const type = quoted?.type || 'chat';
  // En adjuntos, `body` trae la miniatura en base64: el texto útil es el caption
  const text = type === 'chat' ? quoted?.body : quoted?.caption;
  const quote = {
    quotedKey,
    quotedType: type,
    quotedBody: previewOf(typeof text === 'string' ? text : '', type, { filename: quoted?.filename }),
    quotedAuthor: null,
    quotedFromMe: null,
  };

  const stored =
    (quotedKey && (await findQuoted(quotedKey))) ||
    (chatId && quotedKey
      ? await prisma.message
          .findFirst({
            where: { chatId, waMessageId: { endsWith: `_${quotedKey}` } },
            select: { direction: true, authorName: true, authorPhone: true },
          })
          .catch(() => null)
      : null);
  if (stored) {
    quote.quotedFromMe = stored.direction === 'out';
    quote.quotedAuthor = stored.direction === 'out' ? null : stored.authorName || stored.authorPhone;
  } else {
    const participant = serializeId(data.quotedParticipant);
    if (participant?.endsWith('@c.us')) quote.quotedAuthor = participant.split('@')[0];
  }
  return quote;
}

/**
 * Campos de adjunto / ubicación a partir del mensaje de whatsapp-web.js.
 * En ubicaciones, `body` trae la miniatura JPEG en base64: se reemplaza por
 * nombre y dirección del lugar.
 */
/** Respuestas con formato de un asistente de IA: el texto no viene en el cuerpo sino por partes. */
export function richResponseText(data) {
  const texts = (parts, pick) => (parts ?? []).map(pick).filter((t) => typeof t === 'string' && t.trim());
  const fragments = texts(data.richResponse?.fragments, (f) => f?.text);
  const sections = fragments.length
    ? fragments
    : texts(data.unifiedResponse?.sections, (x) => x?.view_model?.primitive?.text);
  return sections.join('\n\n').trim();
}

export function extractContent(msg) {
  const data = msg._data || {};
  const fields = {
    body: msg.body || richResponseText(data),
    mediaMime: data.mimetype || null,
    mediaName: data.filename || null,
    mediaSize: Number.isFinite(data.size) ? data.size : null,
    mediaDuration: msg.duration
      ? Math.round(Number(msg.duration)) || null
      : null,
    latitude: null,
    longitude: null,
  };
  if (msg.type === 'location' && msg.location) {
    fields.latitude = Number(msg.location.latitude) || null;
    fields.longitude = Number(msg.location.longitude) || null;
    fields.body = [msg.location.name, msg.location.address]
      .filter(Boolean)
      .join('\n');
  }
  return fields;
}

/**
 * Obtiene nombre / teléfono / grupo de un chat de WhatsApp.
 * Todas las llamadas a WhatsApp Web son best-effort (pueden fallar).
 */
export async function describeChat(msg, waChatId) {
  const info = {
    name: null,
    phone: waChatId.endsWith('@c.us') ? waChatId.split('@')[0] : null,
    isGroup: waChatId.endsWith('@g.us'),
  };

  try {
    const chat = await msg.getChat();
    info.name = chat?.name || null;
    info.isGroup = !!chat?.isGroup;
  } catch {
    /* ignorar */
  }

  if (!info.isGroup) {
    try {
      // Para mensajes entrantes, el contacto es el remitente.
      // Para salientes, getContact() devuelve el propio usuario, así que no se usa.
      if (!msg.fromMe) {
        const contact = await msg.getContact();
        // Prioridad: nombre en la agenda > nombre del chat > nombre de perfil (pushname).
        // Si el chat no tiene nombre real (solo el número), el pushname es mejor.
        const chatNameIsNumber = !info.name || /^[+\d\s()-]+$/.test(info.name);
        info.name =
          contact?.name ||
          (chatNameIsNumber ? contact?.pushname || info.name : info.name) ||
          null;
        // Ojo: en contactos @lid, contact.number es el LID (no un teléfono), por eso
        // el teléfono se toma únicamente de ids @c.us (ver `phone` arriba).
      }
    } catch {
      /* ignorar */
    }
  }

  return info;
}

/**
 * Crea o actualiza un chat y le aplica el último mensaje.
 */
// Envíos que no hizo una persona: no deben marcar la conversación como atendida
export const AUTOMATED_SOURCES = new Set(['automation', 'schedule']);

// Envíos automáticos en curso por chat. `message_create` puede llegar antes que la
// respuesta de sendMessage() (que trae el origen), así que se anotan antes de enviar.
const pendingAutomated = new Map();
const automatedKey = (businessId, waChatId) => `${businessId}|${waChatId}`;

/**
 * Anota que se está por enviar un mensaje automático a un chat.
 * @returns {() => void} función para liberar la marca
 */
export function markAutomatedSend(businessId, waChatId) {
  const key = automatedKey(businessId, waChatId);
  pendingAutomated.set(key, (pendingAutomated.get(key) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const n = (pendingAutomated.get(key) || 1) - 1;
    if (n > 0) pendingAutomated.set(key, n);
    else pendingAutomated.delete(key);
  };
}

export function isAutomatedOutgoing(businessId, waChatIds, source) {
  if (source) return AUTOMATED_SOURCES.has(source);
  return waChatIds.some((id) => id && pendingAutomated.has(automatedKey(businessId, id)));
}

// Mensajes salientes más viejos que esto (historial importado) no pausan el bot
const TAKEOVER_MAX_AGE_MS = 5 * 60 * 1000;

/** ¿Un saliente hecho por una persona debe pausar las respuestas automáticas? */
export function shouldPauseForHuman({ takeoverMinutes, automated, timestamp, now = Date.now() }) {
  if (!takeoverMinutes || automated) return false;
  return now - new Date(timestamp).getTime() < TAKEOVER_MAX_AGE_MS;
}

/** Pausa el bot en el chat (nunca acorta una pausa más larga ya puesta) */
async function pauseBotFor(chat, minutes) {
  const until = new Date(Date.now() + minutes * 60 * 1000);
  const res = await prisma.chat
    .updateMany({
      where: { id: chat.id, OR: [{ botPausedUntil: null }, { botPausedUntil: { lt: until } }] },
      data: { botPausedUntil: until },
    })
    .catch((err) => {
      console.warn('⚠️  No se pudo pausar el bot del chat:', err.message);
      return null;
    });
  // Solo reflejar en la copia local si la pausa cambió (no acortar una más larga)
  if (res?.count) chat.botPausedUntil = until;
}

async function touchChat(
  business,
  waChatId,
  info,
  { body, type, timestamp, incoming, automated, duration, filename, authorName },
) {
  const text = previewOf(body, type, { duration, filename });
  // En grupos, como en WhatsApp: "Juan: hola"
  const preview = authorName ? previewOf(`${authorName}: ${text}`, 'chat') : text;
  return prisma.chat.upsert({
    where: {
      businessId_waChatId: { businessId: business.id, waChatId },
    },
    create: {
      businessId: business.id,
      waChatId,
      name: info.name,
      phone: info.phone,
      isGroup: info.isGroup,
      lastMessageAt: timestamp,
      lastMessage: preview,
      unreadCount: incoming ? 1 : 0,
    },
    update: {
      ...(info.name && { name: info.name }),
      ...(info.phone && { phone: info.phone }),
      lastMessageAt: timestamp,
      lastMessage: preview,
      archived: false,
      // Si respondió una persona, la conversación se considera leída.
      // Las respuestas automáticas y programadas no: el cliente sigue esperando a alguien.
      // Si escribe el cliente, una conversación pospuesta vuelve a "Esperando" en el acto
      ...(incoming
        ? { unreadCount: { increment: 1 }, snoozedUntil: null }
        : automated
          ? {}
          : { unreadCount: 0, markedUnread: false, snoozedUntil: null }),
    },
  });
}

const saveQueue = createKeyedQueue();

/**
 * Upsert de un mensaje por (businessId, waMessageId), tolerante a carreras:
 * `message_create` y la respuesta de `sendMessage()` pueden llegar casi a la vez.
 */
async function upsertMessage(where, create, update) {
  try {
    return await prisma.message.upsert({ where, create, update });
  } catch (err) {
    if (err.code !== 'P2002') throw err;
    return prisma.message.update({ where, data: update });
  }
}

/**
 * Persiste un mensaje recibido desde whatsapp-web.js (evento `message_create`).
 * Sirve tanto para entrantes como salientes (incluye los enviados desde el celular).
 *
 * @returns {Promise<{ chat, message, created } | null>}
 */
/**
 * Quién escribió un mensaje entrante de un grupo: id (traducido de @lid al número
 * si se puede), número y nombre. En chats individuales devuelve todo en null.
 */
export async function describeAuthor(msg, waChatId, resolveChatId) {
  const none = { author: null, authorName: null, authorPhone: null };
  if (msg.fromMe || !waChatId.endsWith('@g.us')) return none;

  const rawAuthor = serializeId(msg.author) || serializeId(msg._data?.author);
  if (!rawAuthor) return none;
  const author = resolveChatId ? await resolveChatId(rawAuthor).catch(() => rawAuthor) : rawAuthor;
  const authorPhone = author.endsWith('@c.us') ? author.split('@')[0] : null;

  // Nombre: agenda > perfil de WhatsApp (pushname / notifyName)
  let authorName = null;
  try {
    const contact = await msg.getContact();
    authorName = contact?.name || contact?.pushname || null;
  } catch {
    /* se usa notifyName */
  }
  authorName ||= msg._data?.notifyName || null;

  return { author, authorName, authorPhone };
}

/**
 * Parte única del id de un mensaje de WhatsApp ("fromMe_remote_ID[_participant]").
 * El mismo mensaje puede llegar con remote "@lid" o con el número "@c.us";
 * este fragmento es igual en ambos casos.
 */
export const messageKeyId = (waMessageId) => waMessageId?.split('_')[2] || null;

/**
 * Un mensaje guardado, por su id de WhatsApp. Si no está con ese id, lo busca con el otro
 * formato del chat (@lid / @c.us), que comparte la parte final.
 * Devuelve { business, message } o null.
 */
export async function findByWaId(businessId, waMessageId, select = { id: true, chatId: true }) {
  const business = await resolveBusiness(businessId);
  if (!business || !waMessageId) return null;
  const exact = await prisma.message.findUnique({
    where: { businessId_waMessageId: { businessId: business.id, waMessageId } },
    select,
  });
  if (exact) return { business, message: exact };
  const keyId = messageKeyId(waMessageId);
  if (!keyId || keyId.length < 8) return null;
  const sibling = await prisma.message.findFirst({
    where: { businessId: business.id, waMessageId: { contains: `_${keyId}` } },
    select,
  });
  return sibling ? { business, message: sibling } : null;
}

/** Contenido que se deja de mostrar cuando un mensaje se elimina para todos */
const REVOKED_BLANK = {
  body: '',
  hasMedia: false,
  mediaMime: null,
  mediaName: null,
  mediaSize: null,
  mediaDuration: null,
  mediaFile: null,
  latitude: null,
  longitude: null,
  quotedKey: null,
  quotedBody: null,
  quotedType: null,
  quotedAuthor: null,
  quotedFromMe: null,
  reactions: [],
};

/** Lo que la API muestra de un mensaje: si se eliminó para todos, sin su contenido */
export const publicMessage = (m) => (m?.revokedAt ? { ...m, ...REVOKED_BLANK } : m);

/**
 * Busca el mismo mensaje guardado con otro "remote" (@lid vs @c.us) en un chat.
 */
async function findSibling(chatId, waMessageId, direction) {
  const keyId = messageKeyId(waMessageId);
  if (!keyId || keyId.length < 8) return null;
  return prisma.message.findFirst({
    where: { chatId, direction, waMessageId: { contains: `_${keyId}` } },
  });
}

/**
 * @param {string} businessId
 * @param {object} msg Message de whatsapp-web.js
 * @param {{ source?: string, resolveChatId?: (id: string) => Promise<string> }} [opts]
 *   resolveChatId traduce ids "@lid" al número ("@c.us") para que cada persona
 *   tenga una sola conversación.
 */
export function saveWaMessage(businessId, msg, opts = {}) {
  const waMessageId = serializeId(msg?.id);
  // El mismo mensaje puede llegar a la vez por varios caminos (evento en vivo, respuesta
  // del envío, recuperación al conectar). De a uno, sólo el primero lo da por nuevo: si no,
  // se contaría dos veces como no leído y el bot respondería dos veces.
  return saveQueue.run(`${businessId}:${messageKeyId(waMessageId) ?? waMessageId}`, () =>
    persistWaMessage(businessId, msg, opts),
  );
}

async function persistWaMessage(businessId, msg, { source, resolveChatId }) {
  const waMessageId = serializeId(msg?.id);
  if (!waMessageId) {
    console.warn(
      `⚠️  Mensaje sin id descartado (${businessId}, tipo ${msg?.type})`,
    );
    return null;
  }
  if (!isStorable(msg)) return null;

  const incoming = !msg.fromMe;
  const rawChatId = serializeId(incoming ? msg.from : msg.to);
  const waChatId =
    rawChatId && resolveChatId
      ? await resolveChatId(rawChatId).catch(() => rawChatId)
      : rawChatId;
  if (!waChatId) {
    console.warn(
      `⚠️  Mensaje ${waMessageId} sin chat descartado (${businessId})`,
    );
    return null;
  }
  if (
    waChatId === 'status@broadcast' ||
    waChatId.endsWith('@newsletter')
  ) {
    return null;
  }

  const business = await resolveBusiness(businessId);
  if (!business) return null;

  const content = extractContent(msg);
  const { body } = content;
  const timestamp = msg.timestamp ? new Date(msg.timestamp * 1000) : new Date();

  const existing = await prisma.message.findUnique({
    where: {
      businessId_waMessageId: {
        businessId: business.id,
        waMessageId,
      },
    },
    select: { id: true, authorName: true, source: true },
  });

  const authorInfo = await describeAuthor(msg, waChatId, resolveChatId);
  // Mensajes guardados antes de registrar autores: completarlos al reimportar
  if (existing && !existing.authorName && authorInfo.authorName) {
    await prisma.message.update({ where: { id: existing.id }, data: authorInfo });
  }

  // ¿Ya está guardado con el otro formato de id (@lid / @c.us)?
  if (!existing) {
    const knownChat = await prisma.chat.findUnique({
      where: { businessId_waChatId: { businessId: business.id, waChatId } },
    });
    const sibling =
      knownChat &&
      (await findSibling(knownChat.id, waMessageId, incoming ? 'in' : 'out'));
    if (sibling) {
      const patch = {
        ...(source && { source }),
        ...(!sibling.authorName && authorInfo.authorName && authorInfo),
      };
      const message = Object.keys(patch).length
        ? await prisma.message.update({ where: { id: sibling.id }, data: patch })
        : sibling;
      return { chat: knownChat, message, created: false };
    }
  }

  const info = await describeChat(msg, waChatId);
  const chat = existing
    ? await prisma.chat.findUnique({
        where: { businessId_waChatId: { businessId: business.id, waChatId } },
      })
    : await touchChat(business, waChatId, info, {
        body,
        type: msg.type,
        timestamp,
        incoming,
        automated: !incoming && isAutomatedOutgoing(businessId, [rawChatId, waChatId], source),
        duration: content.mediaDuration,
        filename: content.mediaName,
        authorName: authorInfo.authorName,
      });

  if (!chat) return null;

  // Respondió una persona: el bot deja de contestar en este chat un rato
  if (
    !existing &&
    !incoming &&
    shouldPauseForHuman({
      takeoverMinutes: business.humanTakeoverMinutes,
      automated: isAutomatedOutgoing(businessId, [rawChatId, waChatId], source),
      timestamp,
    })
  ) {
    await pauseBotFor(chat, business.humanTakeoverMinutes);
  }

  let message = await upsertMessage(
    {
      businessId_waMessageId: {
        businessId: business.id,
        waMessageId,
      },
    },
    {
      businessId: business.id,
      chatId: chat.id,
      waMessageId,
      direction: incoming ? 'in' : 'out',
      ...content,
      type: msg.type || 'chat',
      hasMedia: !!msg.hasMedia,
      // Ya estaba eliminado para todos cuando se importó
      ...(msg.type === 'revoked' && { revokedAt: timestamp }),
      status: incoming ? 'received' : outgoingStatus(businessId, waMessageId, msg.ack, !existing),
      source: incoming ? null : source || 'phone',
      ...authorInfo,
      ...(await describeQuote(msg, chat.id)),
      timestamp,
    },
    // Si ya existía, solo completar el origen cuando nos lo indican
    source ? { source } : {},
  );

  // Un ack que llegó mientras se grababa la fila no encontró dónde aplicarse y quedó en
  // espera, pero el estado inicial ya se había calculado: se aplica ahora
  if (!existing && !incoming) {
    const late = takeEarlyAck(businessId, waMessageId);
    if (late && statusesBelow(late).includes(message.status)) {
      const r = await prisma.message.updateMany({
        where: { id: message.id, status: { in: statusesBelow(late) } },
        data: { status: late },
      });
      if (r.count) message = { ...message, status: late };
    }
  }

  if (!existing) {
    bus.publish('message.new', businessId, {
      message,
      chat,
      userId: business.userId,
    });
    bus.publish('chat.updated', businessId, { chat, userId: business.userId });
  } else if (source && existing.source !== source) {
    // El evento de WhatsApp ganó y lo guardó como enviado desde el teléfono: avisar el origen real
    bus.publish('message.updated', businessId, { message, chatId: chat.id, userId: business.userId });
  }

  return { chat, message, created: !existing };
}

/**
 * Estado inicial de un saliente. Al crearlo se suma el ack que haya llegado antes
 * que el mensaje (los adjuntos se suben después de crearse en WhatsApp Web).
 */
export function outgoingStatus(businessId, waMessageId, ack, isNew) {
  const status = ackToStatus(ack);
  return isNew ? maxStatus(status, takeEarlyAck(businessId, waMessageId)) : status;
}

/**
 * Actualiza el estado de entrega (ACK) de un mensaje saliente.
 */
export async function updateAck(businessId, msg, ack) {
  const waMessageId = serializeId(msg?.id);
  if (!waMessageId) return;
  const updated = await setOutgoingStatus(businessId, waMessageId, ackToStatus(ack));
  // Todavía no está guardado: se aplica cuando se cree la fila
  if (!updated && msg?.fromMe !== false) rememberAck(businessId, waMessageId, ackToStatus(ack));
}

/**
 * Avanza el estado de entrega de un saliente (nunca lo retrocede: los acks pueden
 * llegar desordenados). Devuelve true si cambió algo.
 */
export async function setOutgoingStatus(businessId, waMessageId, status) {
  const lower = statusesBelow(status);
  if (!lower.length) return false;
  const business = await resolveBusiness(businessId);
  if (!business) return false;

  const result = await prisma.message.updateMany({
    where: { businessId: business.id, waMessageId, status: { in: lower } },
    data: { status },
  });

  if (result.count > 0) {
    bus.publish('message.status', businessId, {
      waMessageId,
      status,
      userId: business.userId,
    });
  }
  return result.count > 0;
}

/**
 * Registra un intento de envío fallido (no existe waMessageId).
 */
export async function recordFailedOutgoing(
  businessId,
  waChatId,
  body,
  source,
  error,
) {
  const business = await resolveBusiness(businessId);
  if (!business) return null;

  const chat = await prisma.chat.upsert({
    where: { businessId_waChatId: { businessId: business.id, waChatId } },
    create: {
      businessId: business.id,
      waChatId,
      phone: waChatId.endsWith('@c.us') ? waChatId.split('@')[0] : null,
    },
    update: {},
  });

  const message = await prisma.message.create({
    data: {
      businessId: business.id,
      chatId: chat.id,
      direction: 'out',
      body,
      status: 'failed',
      error,
      source,
    },
  });

  bus.publish('message.new', businessId, {
    message,
    chat,
    userId: business.userId,
  });
  return message;
}

/**
 * Marca un chat como leído en nuestra DB.
 */
export async function markChatRead(chatId) {
  return prisma.chat.update({
    where: { id: chatId },
    data: { unreadCount: 0, markedUnread: false, snoozedUntil: null },
  });
}

/**
 * Datos para marcar como no leída desde el panel (sólo en nuestra DB, WhatsApp no se
 * entera): vuelve a "Esperando" con al menos 1 sin leer y conserva los que ya tenía.
 */
export const markedUnreadData = (chat) => ({
  unreadCount: Math.max(chat.unreadCount ?? 0, 1),
  markedUnread: true,
  snoozedUntil: null,
});

const laterDate = (a, b) => (!a ? (b ?? null) : !b ? a : a.getTime() >= b.getTime() ? a : b);

/**
 * Datos de la conversación que queda al unir una @lid (`lidChat`) con la del número
 * (`target`): suma los no leídos, toma el último mensaje más nuevo y no pierde lo que
 * se haya marcado en el panel sobre cualquiera de las dos (fijada, pausa del bot).
 */
export function mergedChatData(lidChat, target, phone) {
  const lidNewer = (lidChat.lastMessageAt?.getTime() ?? 0) > (target.lastMessageAt?.getTime() ?? 0);
  const latest = lidNewer ? lidChat : target;
  const lastAutoReplyAt = laterDate(lidChat.lastAutoReplyAt, target.lastAutoReplyAt);
  const autoFrom = lastAutoReplyAt && lastAutoReplyAt === lidChat.lastAutoReplyAt ? lidChat : target;
  return {
    name: target.name || lidChat.name,
    phone,
    unreadCount: (target.unreadCount ?? 0) + (lidChat.unreadCount ?? 0),
    lastMessageAt: latest.lastMessageAt,
    lastMessage: latest.lastMessage,
    lastAutoReplyAt,
    lastAutoRuleId: autoFrom.lastAutoRuleId ?? target.lastAutoRuleId ?? lidChat.lastAutoRuleId ?? null,
    botPausedUntil: laterDate(lidChat.botPausedUntil, target.botPausedUntil),
    pinnedAt: target.pinnedAt ?? lidChat.pinnedAt ?? null,
    markedUnread: !!(target.markedUnread || lidChat.markedUnread),
    snoozedUntil: laterDate(lidChat.snoozedUntil, target.snoozedUntil),
    archived: !!(target.archived && lidChat.archived),
  };
}

/**
 * Une las conversaciones "@lid" con la del número real ("@c.us") de la misma persona.
 * Mueve los mensajes (sin duplicar los que ya estaban con el otro id), las etiquetas y
 * las notas internas, conserva nombre, no leídos, último mensaje, fijado y pausa del
 * bot, y borra el chat @lid.
 *
 * @param {string} businessId
 * @param {(id: string) => Promise<string>} resolveChatId  traduce @lid → @c.us
 * @param {{ db?: typeof prisma }} [options]  `db` para pruebas
 * @returns {Promise<{ merged: number, renamed: number }>}
 */
export async function mergeLidChats(businessId, resolveChatId, { db = prisma } = {}) {
  const business = await resolveBusiness(businessId, db);
  if (!business) return { merged: 0, renamed: 0 };

  const lidChats = await db.chat.findMany({
    where: { businessId: business.id, waChatId: { endsWith: '@lid' } },
  });

  let merged = 0;
  let renamed = 0;

  for (const lidChat of lidChats) {
    const pnId = await resolveChatId(lidChat.waChatId).catch(
      () => lidChat.waChatId,
    );
    if (!pnId || pnId === lidChat.waChatId || !pnId.endsWith('@c.us')) continue;
    const phone = pnId.split('@')[0];

    const target = await db.chat.findUnique({
      where: {
        businessId_waChatId: { businessId: business.id, waChatId: pnId },
      },
    });

    // No hay chat con el número: alcanza con corregir el id del chat @lid
    if (!target) {
      const updated = await db.chat.update({
        where: { id: lidChat.id },
        data: { waChatId: pnId, phone },
      });
      bus.publish('chat.updated', businessId, {
        chat: updated,
        userId: business.userId,
      });
      renamed++;
      continue;
    }

    let mergedChat = null;
    await db.$transaction(
      async (tx) => {
        const [moving, existingTarget] = await Promise.all([
          tx.message.findMany({ where: { chatId: lidChat.id } }),
          tx.message.findMany({
            where: { chatId: target.id },
            select: {
              id: true,
              waMessageId: true,
              direction: true,
              mediaFile: true,
            },
          }),
        ]);
        const inTarget = new Map(
          existingTarget.map((t) => [
            `${t.direction}|${messageKeyId(t.waMessageId)}`,
            t,
          ]),
        );

        const moveIds = [];
        const deleteIds = [];
        for (const m of moving) {
          const dup = inTarget.get(
            `${m.direction}|${messageKeyId(m.waMessageId)}`,
          );
          if (!dup || !messageKeyId(m.waMessageId)) {
            moveIds.push(m.id);
            continue;
          }
          deleteIds.push(m.id);
          // Conservar el adjunto descargado si solo lo tenía la copia @lid
          if (m.mediaFile && !dup.mediaFile) {
            await tx.message.update({
              where: { id: dup.id },
              data: {
                mediaFile: m.mediaFile,
                mediaMime: m.mediaMime,
                mediaName: m.mediaName,
                mediaSize: m.mediaSize,
              },
            });
          }
        }
        if (deleteIds.length)
          await tx.message.deleteMany({ where: { id: { in: deleteIds } } });
        if (moveIds.length) {
          await tx.message.updateMany({
            where: { id: { in: moveIds } },
            data: { chatId: target.id },
          });
        }

        // Etiquetas y notas del panel: borrar el chat @lid se las llevaría en cascada
        const lidTags = await tx.chatTag.findMany({
          where: { chatId: lidChat.id },
          select: { tagId: true, createdAt: true },
        });
        if (lidTags.length) {
          await tx.chatTag.createMany({
            data: lidTags.map((t) => ({ chatId: target.id, tagId: t.tagId, createdAt: t.createdAt })),
            skipDuplicates: true,
          });
        }
        await tx.chatNote.updateMany({
          where: { chatId: lidChat.id },
          data: { chatId: target.id },
        });

        mergedChat = await tx.chat.update({
          where: { id: target.id },
          data: mergedChatData(lidChat, target, phone),
        });
        await tx.chat.delete({ where: { id: lidChat.id } });
      },
      // Neon puede tener latencia alta: más margen que los 5 s por defecto
      { timeout: 60_000, maxWait: 10_000 },
    );

    bus.publish('chat.updated', businessId, {
      chat: mergedChat ?? target,
      userId: business.userId,
    });
    merged++;
  }

  if (merged || renamed) {
    console.log(
      `🔗 ${businessId}: ${merged} chats duplicados unidos, ${renamed} corregidos`,
    );
  }
  return { merged, renamed };
}
