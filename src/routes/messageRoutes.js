import express from 'express';
import prisma from '../lib/prisma.js';

const router = express.Router();

const DIRECTIONS = new Set(['in', 'out']);
const SOURCES = new Set(['dashboard', 'api', 'automation', 'schedule', 'phone']);

/**
 * GET /messages — Feed de mensajes de todas las conversaciones del usuario,
 * más recientes primero (historial de enviados, auditoría de automáticas, etc).
 *
 * Query:
 *   direction  in | out
 *   source     lista separada por coma (dashboard,api,automation,schedule,phone)
 *   businessId filtra por sesión
 *   chatId     filtra por conversación
 *   search     texto a buscar en el cuerpo (2-100 caracteres, sin distinguir mayúsculas)
 *   limit      1-100 (default 30)
 *   before     cursor ISO (timestamp del último recibido)
 */
router.get('/', async (req, res) => {
  const { direction, source, businessId, chatId, before } = req.query;
  const search = typeof req.query.search === 'string' ? req.query.search.trim() : '';
  if (search && (search.length < 2 || search.length > 100)) {
    return res
      .status(400)
      .json({ error: 'La búsqueda debe tener entre 2 y 100 caracteres', code: 'VALIDATION' });
  }
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 30, 1), 100);

  const sources =
    typeof source === 'string'
      ? source.split(',').map((s) => s.trim()).filter((s) => SOURCES.has(s))
      : [];
  const beforeDate = typeof before === 'string' ? new Date(before) : null;

  const messages = await prisma.message.findMany({
    where: {
      business: {
        userId: req.user.id,
        active: true,
        ...(typeof businessId === 'string' && businessId && { businessId }),
      },
      ...(DIRECTIONS.has(direction) && { direction }),
      ...(sources.length && { source: { in: sources } }),
      ...(typeof chatId === 'string' && chatId && { chatId }),
      ...(search && { body: { contains: search, mode: 'insensitive' } }),
      ...(beforeDate && !isNaN(beforeDate) && { timestamp: { lt: beforeDate } }),
    },
    orderBy: { timestamp: 'desc' },
    take: limit,
    include: {
      chat: { select: { id: true, name: true, phone: true, waChatId: true, isGroup: true } },
      business: { select: { businessId: true, name: true } },
    },
  });

  const last = messages.at(-1);
  res.json({
    messages: messages.map(({ business, ...m }) => ({
      ...m,
      businessId: business.businessId,
      businessName: business.name,
    })),
    nextCursor: messages.length === limit && last ? last.timestamp : null,
  });
});

export default router;
