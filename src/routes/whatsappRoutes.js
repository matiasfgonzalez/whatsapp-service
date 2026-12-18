import express from 'express';
import { z } from '../lib/validation.js';
import prisma from '../lib/prisma.js';
import whatsappManager from '../whatsapp/whatsappManager.js';
import {
  claimBusiness,
  getUserBusinessIds,
  getUserBusinesses,
  deactivateBusiness,
  invalidateUserLines,
} from '../lib/businessOwnership.js';
import { invalidateBusinessCache } from '../services/messageStore.js';
import { snoozedWhere, waitingWhere } from '../services/chatPins.js';
import {
  BUSINESS_ID_REGEX,
  validateBusinessId,
  requireOwnership,
  sendManagerError,
  sendValidationError,
  requestSource,
  audit,
} from '../lib/routeHelpers.js';
import { receiveFile, uploadedFile } from '../lib/upload.js';

const router = express.Router();

const sendSchema = z.object({
  businessId: z.string().trim().regex(BUSINESS_ID_REGEX, 'businessId inválido'),
  to: z.string().trim().min(1, 'Campo "to" es obligatorio'),
  message: z
    .string()
    .trim()
    .min(1, 'Campo "message" es obligatorio')
    .max(4096, 'El mensaje no puede superar 4096 caracteres'),
});

const sendAnySchema = sendSchema.omit({ businessId: true });

/**
 * Middleware: valida :businessId y verifica que sea del usuario.
 * Deja el registro en req.business.
 */
const ownsParam = async (req, res, next) => {
  const { businessId } = req.params;
  if (!validateBusinessId(businessId)) {
    return res.status(400).json({ error: 'businessId inválido' });
  }
  const business = await requireOwnership(businessId, req.user.id, res);
  if (!business) return;
  req.business = business;
  next();
};

/**
 * Igual que ownsParam pero toma businessId del body.
 */
const ownsBody = async (req, res, next) => {
  const businessId = req.body?.businessId?.trim?.();
  if (!validateBusinessId(businessId)) {
    return res.status(400).json({ error: 'businessId inválido' });
  }
  const business = await requireOwnership(businessId, req.user.id, res);
  if (!business) return;
  req.business = business;
  next();
};

/**
 * POST /init — Crear (si no existe) e iniciar una sesión de WhatsApp.
 * Body: { businessId, name? }
 * Responde de inmediato; el QR y el estado llegan por /events o /status.
 */
router.post('/init', async (req, res) => {
  const { businessId, name } = req.body || {};

  if (!validateBusinessId(businessId)) {
    return res.status(400).json({
      error: 'businessId es obligatorio (letras, números, - y _, 3-50 caracteres)',
    });
  }

  const trimmedId = businessId.trim();

  try {
    await claimBusiness(trimmedId, req.user.id, name?.trim() || null);
    invalidateBusinessCache(trimmedId);
  } catch (err) {
    if (err.message === 'BUSINESS_TAKEN') {
      return res.status(409).json({
        error: 'Ese identificador ya está en uso. Elegí otro.',
        code: 'BUSINESS_TAKEN',
      });
    }
    console.error('❌ Error al registrar business:', err);
    return res.status(500).json({ error: 'Error interno del servidor' });
  }

  try {
    const result = await whatsappManager.initSession(trimmedId);
    await audit(req, 'session.init', trimmedId);
    res.json({ ...result, businessId: trimmedId });
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * GET /qr/:businessId — QR en base64 (data URL)
 */
router.get('/qr/:businessId', ownsParam, (req, res) => {
  const { businessId } = req.params;
  const qr = whatsappManager.getQR(businessId);

  if (!qr) {
    const status = whatsappManager.getSessionStatus(businessId);
    const hints = {
      connected: 'La sesión ya está conectada, no necesita QR',
      not_found: 'No hay sesión activa. Usá POST /init primero',
    };
    return res.status(404).json({
      error: 'QR no disponible',
      sessionStatus: status,
      hint: hints[status] || 'Esperá un momento, el QR se está generando',
    });
  }

  res.json({ qr });
});

/**
 * POST /send — Enviar mensaje de texto desde una sesión específica
 * Body: { businessId, to, message }
 */
router.post('/send', ownsBody, async (req, res) => {
  const parsed = sendSchema.safeParse(req.body);
  if (!parsed.success) return sendValidationError(res, parsed.error);
  const { businessId, to, message } = parsed.data;

  try {
    const data = await whatsappManager.sendMessage(businessId, to, message, {
      source: requestSource(req),
    });
    await audit(req, 'message.send', businessId, { to });
    res.json({ success: true, data });
  } catch (err) {
    sendManagerError(res, err);
  }
});

const sendMediaSchema = z.object({
  businessId: z.string().trim().regex(BUSINESS_ID_REGEX, 'businessId inválido'),
  to: z.string().trim().min(1, 'Campo "to" es obligatorio'),
  caption: z.string().trim().max(1024, 'El texto no puede superar 1024 caracteres').optional(),
  // Nota de voz: el audio va con micrófono y onda (sin texto). Opus en WebM u Ogg.
  voice: z
    .enum(['true', 'false', '1', '0'], 'voice debe ser true o false')
    .optional()
    .transform((v) => v === 'true' || v === '1'),
}).refine((d) => !(d.voice && d.caption), { message: 'Las notas de voz no llevan texto', path: ['caption'] });

/**
 * POST /send-media — Enviar un archivo a un número (multipart/form-data)
 * Campos: businessId, to, file, caption?, voice? ("true": nota de voz, Opus en WebM u Ogg)
 */
router.post('/send-media', receiveFile, ownsBody, async (req, res) => {
  const parsed = sendMediaSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);
  const file = uploadedFile(req);
  if (!file) return res.status(400).json({ error: 'Falta el archivo', code: 'VALIDATION' });
  const { businessId, to, caption, voice } = parsed.data;

  try {
    const data = await whatsappManager.sendMedia(businessId, to, file, {
      caption: caption || undefined,
      source: requestSource(req),
      voice,
    });
    await audit(req, 'message.send', businessId, {
      to,
      attachment: voice ? 'nota de voz' : file.filename,
      size: file.buffer.length,
    });
    res.status(201).json({ success: true, data });
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * POST /send-message — Enviar usando cualquier sesión conectada DEL USUARIO
 * Body: { to, message }
 */
router.post('/send-message', async (req, res) => {
  const parsed = sendAnySchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);
  const { to, message } = parsed.data;

  try {
    const userBusinessIds = await getUserBusinessIds(req.user.id);
    if (userBusinessIds.length === 0) {
      return res.status(409).json({
        error: 'No tenés sesiones registradas. Creá una sesión primero.',
        code: 'NO_SESSIONS',
      });
    }

    const data = await whatsappManager.sendMessageForUser(to, message, userBusinessIds, {
      source: requestSource(req),
    });
    await audit(req, 'message.send_any', data.businessId, { to });
    res.json({ success: true, data });
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * GET /status/:businessId — Estado de conexión de una sesión
 */
router.get('/status/:businessId', ownsParam, (req, res) => {
  const { businessId } = req.params;
  const status = whatsappManager.getSessionStatus(businessId);
  res.json({
    businessId,
    connected: status === 'connected',
    status,
    hasQR: !!whatsappManager.getQR(businessId),
    error: whatsappManager.getSessionError(businessId),
  });
});

/**
 * GET /profile/:businessId — Info del número conectado
 */
router.get('/profile/:businessId', ownsParam, async (req, res) => {
  try {
    const profile = await whatsappManager.getProfileInfo(req.params.businessId);
    if (!profile) {
      return res.status(409).json({
        error: 'Perfil no disponible. La sesión no está conectada.',
        code: 'SESSION_NOT_CONNECTED',
      });
    }
    res.json(profile);
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * GET /contacts/:businessId?search=&limit= — Contactos de WhatsApp (limit=0 → todos)
 */
router.get('/contacts/:businessId', ownsParam, async (req, res) => {
  const search = typeof req.query.search === 'string' ? req.query.search : '';
  const rawLimit = parseInt(req.query.limit, 10);
  const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 0), 10000) : 50;

  try {
    const result = await whatsappManager.getContacts(req.params.businessId, search, limit);
    if (!result) {
      return res.status(409).json({
        error: 'Contactos no disponibles. La sesión no está conectada.',
        code: 'SESSION_NOT_CONNECTED',
      });
    }
    res.json(result);
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * POST /sync/:businessId — Importa chats y mensajes recientes desde WhatsApp.
 */
router.post('/sync/:businessId', ownsParam, async (req, res) => {
  try {
    const result = await whatsappManager.syncRecentChats(req.params.businessId);
    await audit(req, 'session.sync', req.params.businessId, result);
    res.json(result);
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * GET /sessions — Sesiones activas en memoria del usuario
 */
router.get('/sessions', async (req, res) => {
  try {
    const ids = await getUserBusinessIds(req.user.id);
    const sessions = whatsappManager.listSessionsForUser(ids);
    res.json({ count: sessions.length, sessions });
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * POST /logout — Desvincula el dispositivo (requiere QR nuevo para volver)
 * Body: { businessId }
 */
router.post('/logout', ownsBody, async (req, res) => {
  const businessId = req.business.businessId;
  try {
    const result = await whatsappManager.logout(businessId);
    await audit(req, 'session.logout', businessId);
    res.json(result);
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * POST /restart — Reinicia la sesión (mantiene la vinculación si sigue válida)
 * Body: { businessId }
 */
router.post('/restart', ownsBody, async (req, res) => {
  const businessId = req.business.businessId;
  try {
    const result = await whatsappManager.restart(businessId);
    await audit(req, 'session.restart', businessId);
    res.json(result);
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * GET /businesses — Sesiones registradas del usuario con estado en vivo
 */
router.get('/businesses', async (req, res) => {
  try {
    const businesses = await getUserBusinesses(req.user.id);
    const ids = businesses.map((b) => b.id);

    // Conteos por sesión en una sola query cada uno
    const [chatCounts, unread, snoozed] = await Promise.all([
      prisma.chat.groupBy({
        by: ['businessId'],
        where: { businessId: { in: ids } },
        _count: { _all: true },
      }),
      prisma.chat.groupBy({
        by: ['businessId'],
        where: { businessId: { in: ids }, archived: false, ...waitingWhere() },
        _count: { _all: true },
      }),
      prisma.chat.groupBy({
        by: ['businessId'],
        where: { businessId: { in: ids }, archived: false, ...snoozedWhere() },
        _count: { _all: true },
      }),
    ]);
    const countOf = (rows, id) => rows.find((r) => r.businessId === id)?._count._all || 0;

    const enriched = businesses.map((b) => {
      const status = whatsappManager.getSessionStatus(b.businessId);
      return {
        businessId: b.businessId,
        name: b.name,
        phone: b.phone,
        createdAt: b.createdAt,
        lastConnected: b.lastConnected,
        automationsEnabled: b.automationsEnabled,
        humanTakeoverMinutes: b.humanTakeoverMinutes,
        sessionStatus: status,
        connected: status === 'connected',
        error: whatsappManager.getSessionError(b.businessId),
        chats: countOf(chatCounts, b.id),
        unreadChats: countOf(unread, b.id),
        snoozedChats: countOf(snoozed, b.id),
      };
    });

    res.json({ count: enriched.length, businesses: enriched });
  } catch (err) {
    sendManagerError(res, err);
  }
});

/**
 * GET /businesses/:businessId — Detalle de una sesión
 */
router.get('/businesses/:businessId', ownsParam, (req, res) => {
  const b = req.business;
  const status = whatsappManager.getSessionStatus(b.businessId);
  res.json({
    businessId: b.businessId,
    name: b.name,
    phone: b.phone,
    createdAt: b.createdAt,
    lastConnected: b.lastConnected,
    automationsEnabled: b.automationsEnabled,
    humanTakeoverMinutes: b.humanTakeoverMinutes,
    sessionStatus: status,
    connected: status === 'connected',
    error: whatsappManager.getSessionError(b.businessId),
  });
});

const patchBusinessSchema = z
  .object({
    name: z.string().trim().min(1).max(100).optional(),
    automationsEnabled: z.boolean().optional(),
    humanTakeoverMinutes: z.number().int().min(0).max(10080).optional(),
  })
  .refine((d) => Object.keys(d).length > 0, 'No hay cambios para guardar');

/**
 * PATCH /businesses/:businessId — Renombrar o activar/pausar automatizaciones
 */
router.patch('/businesses/:businessId', ownsParam, async (req, res) => {
  const parsed = patchBusinessSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const updated = await prisma.business.update({
    where: { businessId: req.params.businessId },
    data: parsed.data,
  });
  invalidateBusinessCache(req.params.businessId);
  invalidateUserLines(req.user.id);
  await audit(req, 'business.update', req.params.businessId, parsed.data);
  res.json({
    businessId: updated.businessId,
    name: updated.name,
    automationsEnabled: updated.automationsEnabled,
    humanTakeoverMinutes: updated.humanTakeoverMinutes,
  });
});

/**
 * DELETE /businesses/:businessId — Cierra la sesión, borra credenciales locales
 * y desactiva el negocio (el historial queda en la DB).
 */
router.delete('/businesses/:businessId', ownsParam, async (req, res) => {
  const { businessId } = req.params;
  try {
    await whatsappManager.purge(businessId);
    await deactivateBusiness(businessId, req.user.id);
    invalidateBusinessCache(businessId);

    // Cancelar mensajes programados pendientes y apagar las reglas de esta sesión
    // (si se vuelve a crear con el mismo ID, el historial vuelve pero las reglas quedan pausadas)
    await prisma.$transaction([
      prisma.scheduledMessage.updateMany({
        where: { businessId: req.business.id, status: 'pending' },
        data: { status: 'cancelled', error: 'La sesión fue eliminada' },
      }),
      prisma.autoReplyRule.updateMany({
        where: { businessId: req.business.id, active: true },
        data: { active: false },
      }),
    ]);

    await audit(req, 'business.delete', businessId);
    res.json({ message: `Sesión "${businessId}" eliminada` });
  } catch (err) {
    sendManagerError(res, err);
  }
});

export default router;
