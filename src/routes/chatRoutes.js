import express from 'express';
import { z } from '../lib/validation.js';
import prisma from '../lib/prisma.js';
import whatsappManager from '../whatsapp/whatsappManager.js';
import { IGNORED_TYPES, markChatRead, markedUnreadData, messageKeyId, VISIBLE_TYPE } from '../services/messageStore.js';
import { REACTION_SELECT, publishUpdated, withReactions } from '../services/reactions.js';
import { SHARED_KINDS, sharedWhere, toSharedItem } from '../services/sharedFiles.js';
import { MAX_PINNED, chatPatchData, snoozedWhere, takesPinSlot, waitingWhere } from '../services/chatPins.js';
import {
  DEFAULT_EXPORT_TZ,
  exportDateFormatter,
  exportFilename,
  exportHeader,
  exportLine,
  validTimeZone,
} from '../services/chatExport.js';
import { once } from 'events';
import { countsFrom, responseTimes, waitingSince } from '../services/chatSummary.js';
import bus from '../lib/events.js';
import path from 'path';
import { absoluteMediaPath } from '../services/mediaStore.js';
import { avatarVersion } from '../services/avatarStore.js';
import { afterCursor, encodeCursor, mergeWhere, parseCursor } from '../lib/pagination.js';
import { receiveFile, uploadedFile } from '../lib/upload.js';
import {
  sendManagerError,
  sendValidationError,
  requestSource,
  audit,
} from '../lib/routeHelpers.js';

const router = express.Router();

const chatSelect = {
  id: true,
  waChatId: true,
  name: true,
  phone: true,
  isGroup: true,
  unreadCount: true,
  lastMessageAt: true,
  lastMessage: true,
  archived: true,
  pinnedAt: true,
  snoozedUntil: true,
  botPausedUntil: true,
  avatarFile: true,
  avatarCheckedAt: true,
  business: { select: { businessId: true, name: true } },
  tags: {
    select: { tag: { select: { id: true, name: true, color: true } } },
    orderBy: { createdAt: 'asc' },
  },
};

/**
 * Aplana la relación chat ↔ etiqueta (`tags: [{ id, name, color }]`) y expone la
 * foto de perfil como `avatarVersion` (sin la ruta interna del archivo).
 */
const serializeChat = ({ tags, avatarFile, avatarCheckedAt, ...chat }) => ({
  ...chat,
  tags: (tags || []).map((t) => t.tag),
  avatarVersion: avatarVersion({ avatarFile, avatarCheckedAt }),
});

/**
 * Carga un chat verificando que pertenezca al usuario. Responde 404 si no.
 * Con `detail` incluye etiquetas y cantidad de notas.
 */
async function loadOwnedChat(req, res, { detail = false } = {}) {
  const chat = await prisma.chat.findFirst({
    where: { id: req.params.chatId, business: { userId: req.user.id, active: true } },
    include: {
      business: { select: { id: true, businessId: true, name: true } },
      ...(detail && { tags: chatSelect.tags, _count: { select: { notes: true } } }),
    },
  });
  if (!chat) {
    res.status(404).json({ error: 'Conversación no encontrada', code: 'CHAT_NOT_FOUND' });
    return null;
  }
  return chat;
}

/**
 * GET /chats — Conversaciones del usuario, más recientes primero. La primera página
 * (sin cursor) empieza por las fijadas que cumplan el filtro, la última fijada primero;
 * las páginas siguientes nunca las repiten.
 * Query: businessId?, search?, filter=all|unread|snoozed|archived, tag? (id de etiqueta),
 *        (unread = "Esperando": sin leer y no pospuestas; snoozed = pospuestas vigentes,
 *        ordenadas por la hora en que vuelven, la más próxima primero).
 *        Cada chat trae `waitingSince`: el primer mensaje del cliente sin responder (null si no hay)
 *        order=newest|oldest (oldest: las que esperan hace más tiempo primero),
 *        limit (1-100), cursor (`nextCursor` de la página anterior)
 */
router.get('/', async (req, res) => {
  const { businessId, search, filter = 'all', cursor, tag } = req.query;
  // Pospuestas: primero las que vuelven antes. Si no, por el último mensaje.
  const snoozedView = filter === 'snoozed';
  const sortField = snoozedView ? 'snoozedUntil' : 'lastMessageAt';
  const ascending = snoozedView || req.query.order === 'oldest';
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 40, 1), 100);

  const where = {
    business: {
      userId: req.user.id,
      active: true,
      ...(typeof businessId === 'string' && businessId && { businessId }),
    },
    archived: filter === 'archived',
    ...(filter === 'unread' && waitingWhere()),
    ...(filter === 'snoozed' && snoozedWhere()),
    ...(typeof tag === 'string' && tag && { tags: { some: { tagId: tag } } }),
  };
  if (typeof cursor === 'string' && cursor) {
    const parsed = parseCursor(cursor);
    if (!parsed) {
      return res.status(400).json({ error: 'Cursor inválido', code: 'VALIDATION' });
    }
    // El cursor y el filtro de "Esperando" usan `AND`: hay que sumarlos, no pisar uno con otro
    mergeWhere(where, afterCursor(parsed, sortField, { ascending }));
  }

  if (typeof search === 'string' && search.trim()) {
    const q = search.trim();
    where.OR = [
      { name: { contains: q, mode: 'insensitive' } },
      { phone: { contains: q.replaceAll(/\D/g, '') || q } },
      { lastMessage: { contains: q, mode: 'insensitive' } },
    ];
  }

  const firstPage = !(typeof cursor === 'string' && cursor);
  const [pinned, chats, since] = await Promise.all([
    firstPage
      ? prisma.chat.findMany({
          where: { ...where, pinnedAt: { not: null } },
          orderBy: [{ pinnedAt: 'desc' }, { id: 'desc' }],
          take: MAX_PINNED,
          select: chatSelect,
        })
      : [],
    prisma.chat.findMany({
      where: { ...where, pinnedAt: null },
      orderBy: ascending
        ? [{ [sortField]: { sort: 'asc', nulls: 'last' } }, { id: 'asc' }]
        : [{ [sortField]: { sort: 'desc', nulls: 'last' } }, { id: 'desc' }],
      take: limit,
      select: chatSelect,
    }),
    // Desde cuándo esperan las que tienen no leídos (el primer mensaje sin responder)
    waitingSince(prisma, {
      userId: req.user.id,
      businessId: typeof businessId === 'string' && businessId ? businessId : null,
      ignoredTypes: [...IGNORED_TYPES],
    }),
  ]);

  // Fotos de perfil que faltan o vencieron: se piden en segundo plano y llegan por SSE
  whatsappManager.queueAvatars([...pinned, ...chats]);

  const page = [...pinned, ...chats];
  const last = chats.at(-1);
  res.json({
    chats: page.map((c) => ({ ...serializeChat(c), waitingSince: since.get(c.id) ?? null })),
    nextCursor:
      chats.length === limit && last?.[sortField] ? encodeCursor(last[sortField], last.id) : null,
  });
});

/**
 * GET /chats/:chatId — Detalle de una conversación
 */
router.get('/:chatId', async (req, res) => {
  const chat = await loadOwnedChat(req, res, { detail: true });
  if (!chat) return;
  const { _count, ...rest } = chat;
  whatsappManager.queueAvatars([chat]);
  res.json({
    ...serializeChat(rest),
    notesCount: _count.notes,
    sessionStatus: whatsappManager.getSessionStatus(chat.business.businessId),
  });
});

/**
 * GET /chats/:chatId/messages — Mensajes paginados hacia atrás.
 * Query: before (ISO), beforeId (id del mensaje más viejo ya cargado), limit (1-100).
 * Con beforeId el cursor es (timestamp, id): no se saltean mensajes del mismo segundo.
 * Devuelve en orden cronológico ascendente.
 */
router.get('/:chatId/messages', async (req, res) => {
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 50, 1), 100);
  const before = typeof req.query.before === 'string' ? new Date(req.query.before) : null;
  const beforeId = typeof req.query.beforeId === 'string' ? req.query.beforeId : null;
  const validBefore = before && !isNaN(before);

  const cursor = !validBefore
    ? {}
    : beforeId
      ? {
          OR: [
            { timestamp: { lt: before } },
            { timestamp: before, id: { lt: beforeId } },
          ],
        }
      : { timestamp: { lt: before } };

  // En paralelo: los mensajes se descartan si el chat no es del usuario
  const [chat, rows] = await Promise.all([
    loadOwnedChat(req, res),
    prisma.message.findMany({
      where: { chatId: req.params.chatId, type: VISIBLE_TYPE, ...cursor },
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
      include: { reactions: REACTION_SELECT },
    }),
  ]);
  if (!chat) return;

  res.json({
    messages: rows.reverse().map(withReactions),
    hasMore: rows.length === limit,
  });
});

const starSchema = z.object({ starred: z.boolean() });

/**
 * PATCH /chats/:chatId/messages/:messageId — Destacar o quitar de destacados
 * { starred: boolean }. Sólo en la base del panel: no cambia nada en WhatsApp.
 * Un mensaje eliminado para todos no se puede destacar (sí quitarlo).
 * Avisa en vivo con `message.updated` (sin webhook: es interno).
 */
router.patch('/:chatId/messages/:messageId', async (req, res) => {
  const parsed = starSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const message = await prisma.message.findFirst({
    where: { id: req.params.messageId, chatId: chat.id, type: VISIBLE_TYPE },
    select: { id: true, chatId: true, starredAt: true, revokedAt: true },
  });
  if (!message) return res.status(404).json({ error: 'Mensaje no encontrado', code: 'MESSAGE_NOT_FOUND' });
  const { starred } = parsed.data;
  if (starred && message.revokedAt) {
    return res.status(409).json({ error: 'El mensaje se eliminó', code: 'MESSAGE_REVOKED' });
  }
  if (starred !== !!message.starredAt) {
    await prisma.message.update({
      where: { id: message.id },
      data: { starredAt: starred ? new Date() : null },
    });
    await publishUpdated(chat.business.businessId, { userId: req.user.id }, message, { kind: 'star' });
  }
  const fresh = await prisma.message.findUnique({
    where: { id: message.id },
    include: { reactions: REACTION_SELECT },
  });
  res.json(withReactions(fresh));
});

/**
 * GET /chats/:chatId/shared — Archivos compartidos: kind=media (fotos y videos) | docs |
 * links | starred (destacados). Más nuevos primero, paginado con before + beforeId. Sin cursor trae además los
 * totales de cada tipo.
 */
router.get('/:chatId/shared', async (req, res) => {
  const kind = SHARED_KINDS.includes(req.query.kind) ? req.query.kind : 'media';
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 60);
  const before = typeof req.query.before === 'string' ? new Date(req.query.before) : null;
  const beforeId = typeof req.query.beforeId === 'string' ? req.query.beforeId : null;
  const cursor =
    before && !isNaN(before) && beforeId
      ? { AND: [{ OR: [{ timestamp: { lt: before } }, { timestamp: before, id: { lt: beforeId } }] }] }
      : {};

  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const where = (k) => ({ chatId: chat.id, type: VISIBLE_TYPE, ...sharedWhere(k) });
  const [rows, counts] = await Promise.all([
    prisma.message.findMany({
      // El tipo de "media"/"docs" pisa al de VISIBLE_TYPE (es más estricto)
      where: { ...where(kind), ...cursor },
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: limit,
    }),
    Object.keys(cursor).length
      ? null
      : Promise.all(SHARED_KINDS.map((k) => prisma.message.count({ where: where(k) }))).then((n) =>
          Object.fromEntries(SHARED_KINDS.map((k, i) => [k, n[i]])),
        ),
  ]);
  res.json({
    items: rows.map((m) => toSharedItem(m, kind)),
    hasMore: rows.length === limit,
    ...(counts && { counts }),
  });
});

const SUMMARY_RECENT = 500;

/**
 * GET /chats/:chatId/summary — Para la ficha del contacto: mensajes de cada lado,
 * desde cuándo conversan y la mediana del tiempo de respuesta de una persona en los
 * últimos 500 mensajes (las respuestas automáticas no cuentan).
 */
router.get('/:chatId/summary', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const where = { chatId: chat.id, type: VISIBLE_TYPE };
  const [groups, first, recent] = await Promise.all([
    prisma.message.groupBy({ by: ['direction', 'source'], where, _count: { _all: true } }),
    prisma.message.findFirst({ where, orderBy: [{ timestamp: 'asc' }, { id: 'asc' }], select: { timestamp: true } }),
    prisma.message.findMany({
      where,
      orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: SUMMARY_RECENT,
      select: { direction: true, timestamp: true, source: true },
    }),
  ]);
  res.json({
    messages: countsFrom(groups),
    firstMessageAt: first?.timestamp ?? null,
    response: responseTimes(recent.reverse()),
  });
});

const EXPORT_BATCH = 1000;

/**
 * GET /chats/:chatId/export?tz=America/Argentina/Buenos_Aires — La conversación
 * completa en texto (como "Exportar chat" de WhatsApp), de a lotes y en streaming.
 * Sin adjuntos; lo eliminado para todos sale sólo como aviso. Queda en la actividad.
 */
router.get('/:chatId/export', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const formatDate = exportDateFormatter(validTimeZone(req.query.tz) ?? DEFAULT_EXPORT_TZ);
  const contactName = chat.name || (chat.phone ? `+${chat.phone}` : chat.isGroup ? 'Grupo' : 'Contacto');
  const ctx = { formatDate, contactName, isGroup: chat.isGroup };

  res.attachment(exportFilename(contactName));
  res.type('text/plain; charset=utf-8');
  res.set('Cache-Control', 'private, no-store');
  // BOM: el Bloc de notas y Excel reconocen el UTF-8 (acentos y emojis)
  res.write(
    '\uFEFF' +
      exportHeader(
        { contactName, phone: chat.phone, lineName: chat.business.name || chat.business.businessId },
        formatDate,
      ),
  );

  let count = 0;
  let cursor = null;
  while (!res.destroyed) {
    const rows = await prisma.message.findMany({
      where: {
        chatId: chat.id,
        type: VISIBLE_TYPE,
        ...(cursor && {
          OR: [{ timestamp: { gt: cursor.timestamp } }, { timestamp: cursor.timestamp, id: { gt: cursor.id } }],
        }),
      },
      orderBy: [{ timestamp: 'asc' }, { id: 'asc' }],
      take: EXPORT_BATCH,
      select: {
        id: true,
        timestamp: true,
        direction: true,
        body: true,
        type: true,
        mediaName: true,
        author: true,
        authorName: true,
        authorPhone: true,
        editedAt: true,
        revokedAt: true,
      },
    });
    if (rows.length) {
      count += rows.length;
      // Contrapresión: esperar a que el cliente lea (o se vaya) antes del próximo lote
      if (!res.write(rows.map((m) => exportLine(m, ctx)).join('\n') + '\n')) {
        await Promise.race([once(res, 'drain'), once(res, 'close')]);
      }
    }
    if (rows.length < EXPORT_BATCH) break;
    cursor = rows.at(-1);
  }
  res.end();
  audit(req, 'chat.export', chat.business.businessId, { chatId: chat.id, messages: count }).catch(() => {});
});

// Tipos que el navegador puede mostrar/reproducir sin riesgo; el resto se descarga.
// Lista cerrada a propósito: image/svg+xml o text/html servidos inline ejecutarían
// scripts en el origen del dashboard (XSS).
const SAFE_INLINE_MIME = new Set([
  'image/jpeg',
  'image/png',
  'image/webp',
  'image/gif',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/webm',
  'audio/amr',
  'video/mp4',
  'video/webm',
  'video/3gpp',
]);
const baseMime = (mime) => mime.split(';')[0].trim().toLowerCase();

/**
 * GET /chats/:chatId/messages/:messageId/media — Archivo adjunto de un mensaje.
 * Si todavía no está en el servidor lo descarga de WhatsApp (requiere la línea conectada).
 * Soporta Range (adelantar audios y videos). ?download=1 fuerza la descarga.
 */
router.get('/:chatId/messages/:messageId/media', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;

  let message = await prisma.message.findFirst({
    where: { id: req.params.messageId, chatId: chat.id },
  });
  if (!message?.hasMedia) {
    return res.status(404).json({ error: 'Este mensaje no tiene adjuntos', code: 'NO_MEDIA' });
  }
  if (message.revokedAt) {
    return res.status(404).json({ error: 'Este mensaje se eliminó para todos', code: 'MESSAGE_REVOKED' });
  }

  try {
    message = await whatsappManager.ensureMedia(chat.business.businessId, message);
  } catch (err) {
    return sendManagerError(res, err);
  }

  const rawMime = message.mediaMime || 'application/octet-stream';
  const inline = SAFE_INLINE_MIME.has(baseMime(rawMime));
  // Lo que no se muestra inline se entrega como binario genérico: el navegador nunca lo interpreta
  const mime = inline ? rawMime : 'application/octet-stream';
  const filename = message.mediaName || path.basename(message.mediaFile);
  if (req.query.download === '1' || !inline) {
    res.attachment(filename);
  }
  res.sendFile(absoluteMediaPath(message.mediaFile), {
    headers: {
      'Content-Type': mime,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      // Los adjuntos no cambian nunca: el navegador puede guardarlos en caché
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  });
});

/**
 * GET /chats/:chatId/avatar — Foto de perfil guardada. 404 si no tiene o todavía no
 * se consultó (se pide sola al listar las conversaciones).
 */
router.get('/:chatId/avatar', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  if (!chat.avatarFile) {
    return res.status(404).json({ error: 'Sin foto de perfil', code: 'NO_AVATAR' });
  }
  const ext = path.extname(chat.avatarFile).slice(1);
  const type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[ext];
  if (!type) return res.status(404).json({ error: 'Sin foto de perfil', code: 'NO_AVATAR' });
  res.sendFile(absoluteMediaPath(chat.avatarFile), {
    headers: {
      'Content-Type': type,
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; sandbox",
      // La URL lleva la versión (?v=): si la foto cambia, cambia la URL
      'Cache-Control': 'private, max-age=31536000, immutable',
    },
  }, (err) => {
    if (err && !res.headersSent) {
      res.status(404).json({ error: 'Sin foto de perfil', code: 'NO_AVATAR' });
    }
  });
});

const sendSchema = z.object({
  body: z
    .string()
    .trim()
    .min(1, 'El mensaje no puede estar vacío')
    .max(4096, 'El mensaje no puede superar 4096 caracteres'),
  // replyTo: id interno del mensaje a citar (dashboard). quotedMessageId: id de WhatsApp (API)
  replyTo: z.string().uuid('replyTo inválido').optional(),
  quotedMessageId: z.string().max(200).optional(),
});

const attachmentSchema = z.object({
  caption: z.string().trim().max(1024, 'El texto no puede superar 1024 caracteres').optional(),
  replyTo: z.string().uuid('replyTo inválido').optional(),
  // Nota de voz: el audio va con micrófono y onda (sin texto). Opus en WebM u Ogg.
  voice: z
    .enum(['true', 'false', '1', '0'], 'voice debe ser true o false')
    .optional()
    .transform((v) => v === 'true' || v === '1'),
}).refine((d) => !(d.voice && d.caption), { message: 'Las notas de voz no llevan texto', path: ['caption'] });

/**
 * POST /chats/:chatId/attachments — Enviar un archivo (multipart/form-data)
 * Campos: file (obligatorio), caption?, replyTo? (id interno de un mensaje del chat),
 * voice? ("true": nota de voz; el archivo tiene que ser Opus en WebM u Ogg)
 */
router.post('/:chatId/attachments', receiveFile, async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const file = uploadedFile(req);
  if (!file) {
    return res.status(400).json({ error: 'Falta el archivo', code: 'VALIDATION' });
  }

  const parsed = attachmentSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  let quotedMessageId;
  if (parsed.data.replyTo) {
    const target = await prisma.message.findFirst({
      where: { id: parsed.data.replyTo, chatId: chat.id },
      select: { waMessageId: true },
    });
    if (!target?.waMessageId) {
      return res
        .status(404)
        .json({ error: 'No se puede responder a ese mensaje', code: 'QUOTE_NOT_FOUND' });
    }
    quotedMessageId = target.waMessageId;
  }

  try {
    const data = await whatsappManager.sendMedia(chat.business.businessId, chat.waChatId, file, {
      caption: parsed.data.caption || undefined,
      source: requestSource(req),
      quotedMessageId,
      voice: parsed.data.voice,
    });
    await audit(req, 'message.send', chat.business.businessId, {
      to: chat.phone || chat.waChatId,
      attachment: parsed.data.voice ? 'nota de voz' : file.filename,
      size: file.buffer.length,
    });
    res.status(201).json({ success: true, data });
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * POST /chats/:chatId/messages — Responder en una conversación existente
 */
router.post('/:chatId/messages', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;

  const parsed = sendSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  // Mensaje citado: tiene que ser de esta misma conversación
  let target = null;
  if (parsed.data.replyTo) {
    target = await prisma.message.findFirst({
      where: { id: parsed.data.replyTo, chatId: chat.id },
    });
    if (!target?.waMessageId) {
      return res
        .status(404)
        .json({ error: 'No se puede responder a ese mensaje', code: 'QUOTE_NOT_FOUND' });
    }
  }

  try {
    const data = await whatsappManager.sendMessage(
      chat.business.businessId,
      chat.waChatId,
      parsed.data.body,
      {
        source: requestSource(req),
        quotedMessageId: target?.waMessageId ?? parsed.data.quotedMessageId,
      },
    );
    // Asegurar la copia de la cita aunque WhatsApp no la devuelva en el mensaje enviado
    if (target && data.messageId) {
      const saved = await prisma.message.findUnique({
        where: { id: data.messageId },
        select: { quotedKey: true },
      });
      if (saved && !saved.quotedKey) {
        const updated = await prisma.message.update({
          where: { id: data.messageId },
          data: {
            quotedKey: messageKeyId(target.waMessageId),
            quotedBody: (target.body || '').slice(0, 120) || `[${target.type}]`,
            quotedType: target.type,
            quotedFromMe: target.direction === 'out',
            quotedAuthor:
              target.direction === 'out' ? null : target.authorName || target.authorPhone || chat.name,
          },
        });
        bus.publish('message.updated', chat.business.businessId, {
          message: updated,
          chatId: chat.id,
          userId: req.user.id,
        });
      }
    }
    await audit(req, 'message.send', chat.business.businessId, {
      to: chat.phone || chat.waChatId,
    });
    res.status(201).json({ success: true, data });
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * POST /chats/:chatId/read — Marca como leída (en la DB y en WhatsApp)
 */
router.post('/:chatId/read', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;

  const updated = await markChatRead(chat.id);
  const seen = await whatsappManager.sendSeen(chat.business.businessId, chat.waChatId);
  bus.publish('chat.updated', chat.business.businessId, {
    chat: updated,
    userId: req.user.id,
  });
  res.json({ success: true, seenOnWhatsApp: seen });
});

/**
 * POST /chats/:chatId/unread — Marca como no leída, sólo en el panel (no se avisa a WhatsApp)
 */
router.post('/:chatId/unread', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;

  const updated = await prisma.chat.update({ where: { id: chat.id }, data: markedUnreadData(chat) });
  bus.publish('chat.updated', chat.business.businessId, { chat: updated, userId: req.user.id });
  res.json({ success: true, unreadCount: updated.unreadCount });
});

/**
 * POST /chats/:chatId/sync — Importa historial de la conversación desde WhatsApp
 */
router.post('/:chatId/sync', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  try {
    const result = await whatsappManager.syncChatHistory(
      chat.business.businessId,
      chat.waChatId,
      Math.min(parseInt(req.body?.limit, 10) || 50, 200),
    );
    res.json(result);
  } catch (err) {
    sendManagerError(res, err);
  }
});

const patchSchema = z
  .object({
    archived: z.boolean().optional(),
    name: z.string().trim().min(1).max(100).optional(),
    // Fijar arriba de la lista del panel (no cambia nada en WhatsApp)
    pinned: z.boolean().optional(),
    // Posponer: fuera de "Esperando" hasta esa fecha (null = quitar)
    snoozedUntil: z.coerce
      .date()
      .refine((d) => d.getTime() > Date.now(), 'La fecha tiene que ser futura')
      .refine((d) => d.getTime() < Date.now() + 31 * 24 * 3600 * 1000, 'Máximo 30 días')
      .nullable()
      .optional(),
    // Pausar las respuestas automáticas en esta conversación (null = reactivar)
    botPausedUntil: z.coerce
      .date()
      .refine((d) => d.getTime() < Date.now() + 31 * 24 * 3600 * 1000, 'Máximo 30 días')
      .nullable()
      .optional(),
  })
  .refine((d) => Object.keys(d).length > 0, 'No hay cambios para guardar');

/**
 * PATCH /chats/:chatId — Archivar / renombrar contacto / fijar (`pinned`) / posponer
 * (`snoozedUntil`) / pausar el bot (`botPausedUntil`). Archivar desfija y quita la
 * posposición; fijar o posponer una archivada la devuelve a la bandeja.
 */
router.patch('/:chatId', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;

  const parsed = patchSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const data = chatPatchData(parsed.data, chat);
  if (takesPinSlot(data, chat)) {
    const pinnedCount = await prisma.chat.count({
      where: { business: { userId: req.user.id, active: true }, pinnedAt: { not: null }, archived: false },
    });
    if (pinnedCount >= MAX_PINNED) {
      return res.status(409).json({
        error: `Podés fijar hasta ${MAX_PINNED} conversaciones. Desfijá otra primero.`,
        code: 'PIN_LIMIT',
      });
    }
  }

  const updated = await prisma.chat.update({
    where: { id: chat.id },
    data,
    select: chatSelect,
  });
  const payload = serializeChat(updated);
  bus.publish('chat.updated', chat.business.businessId, {
    chat: payload,
    userId: req.user.id,
  });
  res.json(payload);
});

const chatTagsSchema = z.object({
  tagIds: z.array(z.string().uuid('Etiqueta inválida')).max(20, 'Máximo 20 etiquetas por conversación'),
});

/**
 * PUT /chats/:chatId/tags — Reemplaza las etiquetas de la conversación { tagIds: [] }
 */
router.put('/:chatId/tags', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;

  const parsed = chatTagsSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);
  const tagIds = [...new Set(parsed.data.tagIds)];

  const owned = await prisma.tag.count({ where: { id: { in: tagIds }, userId: req.user.id } });
  if (owned !== tagIds.length) {
    return res.status(404).json({ error: 'Etiqueta no encontrada', code: 'TAG_NOT_FOUND' });
  }

  await prisma.$transaction([
    prisma.chatTag.deleteMany({ where: { chatId: chat.id, tagId: { notIn: tagIds } } }),
    prisma.chatTag.createMany({
      data: tagIds.map((tagId) => ({ chatId: chat.id, tagId })),
      skipDuplicates: true,
    }),
  ]);

  const updated = await prisma.chat.findUnique({ where: { id: chat.id }, select: chatSelect });
  const payload = serializeChat(updated);
  bus.publish('chat.updated', chat.business.businessId, { chat: payload, userId: req.user.id });
  res.json(payload);
});

const noteSelect = {
  id: true,
  body: true,
  createdAt: true,
  updatedAt: true,
  user: { select: { id: true, name: true, imageUrl: true } },
};

/**
 * GET /chats/:chatId/notes — Notas internas (no se envían al cliente), más nuevas primero
 */
router.get('/:chatId/notes', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const notes = await prisma.chatNote.findMany({
    where: { chatId: chat.id },
    orderBy: { createdAt: 'desc' },
    take: 200,
    select: noteSelect,
  });
  res.json(notes);
});

const noteSchema = z.object({
  body: z
    .string()
    .trim()
    .min(1, 'La nota no puede estar vacía')
    .max(2000, 'La nota no puede superar 2000 caracteres'),
});

/**
 * POST /chats/:chatId/notes — Agregar nota interna { body }
 */
router.post('/:chatId/notes', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const parsed = noteSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const note = await prisma.chatNote.create({
    data: { chatId: chat.id, userId: req.user.id, body: parsed.data.body },
    select: noteSelect,
  });
  res.status(201).json(note);
});

async function loadOwnedNote(req, res, chat) {
  const note = await prisma.chatNote.findFirst({
    where: { id: req.params.noteId, chatId: chat.id },
  });
  if (!note) {
    res.status(404).json({ error: 'Nota no encontrada', code: 'NOTE_NOT_FOUND' });
    return null;
  }
  return note;
}

/**
 * PATCH /chats/:chatId/notes/:noteId — Editar nota { body }
 */
router.patch('/:chatId/notes/:noteId', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const note = await loadOwnedNote(req, res, chat);
  if (!note) return;
  const parsed = noteSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const updated = await prisma.chatNote.update({
    where: { id: note.id },
    data: { body: parsed.data.body },
    select: noteSelect,
  });
  res.json(updated);
});

/**
 * DELETE /chats/:chatId/notes/:noteId
 */
router.delete('/:chatId/notes/:noteId', async (req, res) => {
  const chat = await loadOwnedChat(req, res);
  if (!chat) return;
  const note = await loadOwnedNote(req, res, chat);
  if (!note) return;
  await prisma.chatNote.delete({ where: { id: note.id } });
  res.json({ message: 'Nota eliminada' });
});

export default router;
