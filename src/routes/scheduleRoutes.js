import express from 'express';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import { normalizePhone, isWaChatId } from '../lib/phone.js';
import {
  BUSINESS_ID_REGEX,
  requireOwnership,
  sendValidationError,
  audit,
} from '../lib/routeHelpers.js';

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

  const { businessId, to, ...data } = parsed.data;
  const item = await prisma.scheduledMessage.create({
    data: {
      ...data,
      to: isWaChatId(to) ? to : normalizePhone(to),
      businessId: business.id,
      createdBy: req.user.id,
    },
    include: { business: { select: { businessId: true, name: true } } },
  });
  await audit(req, 'schedule.create', businessId, { to, sendAt: data.sendAt });
  res.status(201).json(serialize(item));
});

/**
 * DELETE /scheduled/:id — Cancelar (solo si está pendiente)
 */
router.delete('/:id', async (req, res) => {
  const result = await prisma.scheduledMessage.updateMany({
    where: { id: req.params.id, status: 'pending', business: { userId: req.user.id } },
    data: { status: 'cancelled' },
  });
  if (result.count === 0) {
    return res
      .status(404)
      .json({ error: 'No se encontró un mensaje pendiente con ese id' });
  }
  res.json({ message: 'Mensaje programado cancelado' });
});

export default router;
