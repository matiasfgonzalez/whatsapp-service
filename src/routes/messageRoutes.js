import express from 'express';
import prisma from '../lib/prisma.js';
import { getUserLines } from '../lib/businessOwnership.js';
import { afterCursor, encodeCursor, mergeNewest, parseCursor } from '../lib/pagination.js';
import { publicMessage, VISIBLE_TYPE } from '../services/messageStore.js';

const router = express.Router();

// Hasta esta cantidad de líneas se consulta una por una, en paralelo
const MAX_PARALLEL_LINES = 8;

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
 *   before     `nextCursor` de la página anterior, o una fecha ISO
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

  const lines = (await getUserLines(req.user.id)).filter(
    (l) => typeof businessId !== 'string' || !businessId || l.businessId === businessId,
  );
  const lineById = new Map(lines.map((l) => [l.id, l]));

  const newest = (businessFilter) => prisma.message.findMany({
    where: {
      businessId: businessFilter,
      type: VISIBLE_TYPE,
      ...(DIRECTIONS.has(direction) && { direction }),
      ...(sources.length && { source: { in: sources } }),
      ...(typeof chatId === 'string' && chatId && { chatId }),
      // Lo eliminado para todos no aparece al buscar
      ...(search && { body: { contains: search, mode: 'insensitive' }, revokedAt: null }),
      ...afterCursor(parseCursor(before), 'timestamp'),
    },
    orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
    take: limit,
    include: {
      chat: { select: { id: true, name: true, phone: true, waChatId: true, isGroup: true } },
    },
  });

  // Los últimos N de cada línea salen directo del índice (línea, fecha). Pedirlos todos
  // juntos obliga a Postgres a recorrer y ordenar el historial completo del usuario.
  const messages =
    lines.length <= MAX_PARALLEL_LINES
      ? mergeNewest(await Promise.all(lines.map((l) => newest(l.id))), limit)
      : await newest({ in: [...lineById.keys()] });

  const last = messages.at(-1);
  res.json({
    messages: messages.map((m) => {
      const line = lineById.get(m.businessId);
      return { ...publicMessage(m), businessId: line.businessId, businessName: line.name };
    }),
    nextCursor: messages.length === limit && last ? encodeCursor(last.timestamp, last.id) : null,
  });
});

export default router;
