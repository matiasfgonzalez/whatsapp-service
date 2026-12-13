import express from 'express';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import { normalizePhone, isWaChatId } from '../lib/phone.js';
import {
  BUSINESS_ID_REGEX,
  requireOwnership,
  sendValidationError,
  audit,
} from '../lib/routeHelpers.js';
import { RECURRENCES, nextScheduledItem } from '../services/recurrence.js';
import { DEFAULT_TZ, isValidTimeZone } from '../services/automationRules.js';

const router = express.Router();

const scheduleSchema = z.object({
  businessId: z.string().regex(BUSINESS_ID_REGEX, 'businessId inválido'),
  to: z
    .string()
    .trim()
    .refine((v) => isWaChatId(v) || normalizePhone(v), {
      message: 'Número inválido. Usá código de país + número (ej: 5491112345678)',
    }),
  body: z.string().trim().min(1, 'El mensaje no puede estar vacío').max(4096),
  sendAt: z.coerce
    .date()
    .refine((d) => d.getTime() > Date.now() - 60_000, {
      message: 'La fecha debe ser futura',
    })
    .refine((d) => d.getTime() < Date.now() + 365 * 24 * 3600 * 1000, {
      message: 'La fecha no puede superar un año',
    }),
  // Repetición: none (una vez) | daily | weekdays | weekly | monthly
  recurrence: z
    .enum(['none', ...RECURRENCES], {
      errorMap: () => ({ message: 'Repetición inválida' }),
    })
    .default('none'),
  // Último día en que puede enviarse (inclusive). Vacío = sin fin
  recurrenceUntil: z.coerce.date().nullish(),
  timeZone: z
    .string()
    .refine(isValidTimeZone, { message: 'Zona horaria inválida' })
    .optional(),
}).refine((d) => !d.recurrenceUntil || d.recurrence === 'none' || d.recurrenceUntil > d.sendAt, {
  message: 'La fecha de fin debe ser posterior al primer envío',
  path: ['recurrenceUntil'],
});

const serialize = (s) => ({ ...s, businessId: s.business.businessId, businessName: s.business.name, business: undefined });

const STATUSES = new Set(['pending', 'processing', 'sent', 'failed', 'cancelled']);

/**
 * GET /scheduled?status=pending  |  ?status=sent,failed,cancelled
 * Pendientes: el próximo primero. Historial: el más reciente primero.
 */
router.get('/', async (req, res) => {
  const statuses =
    typeof req.query.status === 'string'
      ? req.query.status.split(',').map((s) => s.trim()).filter((s) => STATUSES.has(s))
      : [];
  const onlyPending = statuses.length > 0 && statuses.every((s) => s === 'pending' || s === 'processing');

  const items = await prisma.scheduledMessage.findMany({
    where: {
      business: { userId: req.user.id },
      ...(statuses.length && { status: { in: statuses } }),
    },
    include: { business: { select: { businessId: true, name: true } } },
    orderBy: { sendAt: onlyPending ? 'asc' : 'desc' },
    take: 200,
  });
  res.json(items.map(serialize));
});

/**
 * POST /scheduled — Programar un mensaje
 */
router.post('/', async (req, res) => {
  const parsed = scheduleSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const business = await requireOwnership(parsed.data.businessId, req.user.id, res);
  if (!business) return;

  const { businessId, to, recurrence, recurrenceUntil, timeZone, ...data } = parsed.data;
  const repeats = recurrence !== 'none';
  const item = await prisma.scheduledMessage.create({
    data: {
      ...data,
      to: isWaChatId(to) ? to : normalizePhone(to),
      businessId: business.id,
      createdBy: req.user.id,
      ...(repeats && {
        recurrence,
        recurrenceUntil: recurrenceUntil ?? null,
        seriesId: randomUUID(),
        seriesStart: data.sendAt,
        timeZone: timeZone || DEFAULT_TZ,
      }),
    },
    include: { business: { select: { businessId: true, name: true } } },
  });
  await audit(req, 'schedule.create', businessId, {
    to,
    sendAt: data.sendAt,
    ...(repeats && { recurrence }),
  });
  res.status(201).json(serialize(item));
});

const notPending = (res) =>
  res
    .status(404)
    .json({ error: 'No se encontró un mensaje pendiente con ese id', code: 'SCHEDULE_NOT_FOUND' });

/**
 * DELETE /scheduled/:id — Cancelar (solo si está pendiente).
 * En un mensaje que se repite termina la serie (solo existe la próxima ocurrencia).
 */
router.delete('/:id', async (req, res) => {
  const item = await prisma.scheduledMessage.findFirst({
    where: { id: req.params.id, status: 'pending', business: { userId: req.user.id } },
    select: { id: true, recurrence: true },
  });
  if (!item) return notPending(res);
  const result = await prisma.scheduledMessage.updateMany({
    where: { id: item.id, status: 'pending' },
    data: { status: 'cancelled' },
  });
  if (result.count === 0) return notPending(res);
  res.json({
    message: item.recurrence ? 'Repetición cancelada' : 'Mensaje programado cancelado',
  });
});

/**
 * POST /scheduled/:id/skip — Saltear solo esta ocurrencia de una serie:
 * se cancela y se programa la siguiente.
 */
router.post('/:id/skip', async (req, res) => {
  const item = await prisma.scheduledMessage.findFirst({
    where: { id: req.params.id, status: 'pending', business: { userId: req.user.id } },
  });
  if (!item) return notPending(res);
  if (!item.recurrence) {
    return res
      .status(400)
      .json({ error: 'Solo se pueden saltear mensajes que se repiten', code: 'NOT_RECURRING' });
  }

  const next = nextScheduledItem(item, new Date(), DEFAULT_TZ);
  const created = await prisma.$transaction(async (tx) => {
    const claimed = await tx.scheduledMessage.updateMany({
      where: { id: item.id, status: 'pending' },
      data: { status: 'cancelled', error: 'Salteado' },
    });
    if (claimed.count === 0) return undefined;
    return next
      ? tx.scheduledMessage.create({
          data: next,
          include: { business: { select: { businessId: true, name: true } } },
        })
      : null;
  });
  if (created === undefined) return notPending(res);
  res.json({ next: created ? serialize(created) : null });
});

export default router;
