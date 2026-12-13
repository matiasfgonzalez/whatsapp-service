import express from 'express';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import { encryptApiKey } from '../lib/apiKeyHash.js';
import { generateWebhookSecret, validateWebhookUrl } from '../lib/webhookSecurity.js';
import { BUSINESS_ID_REGEX, sendValidationError, audit } from '../lib/routeHelpers.js';
import {
  MAX_WEBHOOKS_PER_USER,
  WEBHOOK_EVENTS,
  enqueue,
  invalidateWebhookCache,
  redeliver,
} from '../services/webhooks.js';

const router = express.Router();

const urlField = z
  .string()
  .trim()
  .max(2000, 'URL demasiado larga')
  .superRefine((v, ctx) => {
    const problem = validateWebhookUrl(v);
    if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: problem });
  });

const eventsField = z
  .array(z.enum(WEBHOOK_EVENTS, { errorMap: () => ({ message: 'Evento desconocido' }) }))
  .min(1, 'Elegí al menos un evento')
  .transform((list) => [...new Set(list)]);

const businessField = z
  .string()
  .regex(BUSINESS_ID_REGEX, 'businessId inválido')
  .nullish();

const createSchema = z.object({
  url: urlField,
  events: eventsField,
  businessId: businessField,
  description: z.string().trim().max(200).optional(),
});

const updateSchema = z
  .object({
    url: urlField.optional(),
    events: eventsField.optional(),
    businessId: businessField,
    description: z.string().trim().max(200).nullish(),
    active: z.boolean().optional(),
  })
  .refine((d) => Object.keys(d).length > 0, 'No hay cambios para guardar');

const webhookSelect = {
  id: true,
  url: true,
  description: true,
  events: true,
  secretHint: true,
  active: true,
  failureCount: true,
  disabledReason: true,
  lastDeliveryAt: true,
  createdAt: true,
  updatedAt: true,
  business: { select: { businessId: true, name: true } },
};

const serialize = ({ business, ...hook }) => ({
  ...hook,
  businessId: business?.businessId ?? null,
  businessName: business?.name ?? null,
});

const newSecret = () => {
  const secret = generateWebhookSecret();
  return {
    secret,
    data: { secretEncrypted: encryptApiKey(secret), secretHint: `…${secret.slice(-6)}` },
  };
};

/** businessId humano → id interno (validando que sea del usuario). undefined = no se envió */
async function resolveOwnedBusiness(req, res, businessId) {
  if (businessId === undefined) return { ok: true, value: undefined };
  if (businessId === null || businessId === '') return { ok: true, value: null };
  const business = await prisma.business.findFirst({
    where: { businessId, userId: req.user.id, active: true },
    select: { id: true },
  });
  if (!business) {
    res.status(404).json({ error: 'Línea no encontrada', code: 'BUSINESS_NOT_FOUND' });
    return { ok: false };
  }
  return { ok: true, value: business.id };
}

async function loadOwned(req, res) {
  const hook = await prisma.webhook.findFirst({
    where: { id: req.params.id, userId: req.user.id },
  });
  if (!hook) res.status(404).json({ error: 'Webhook no encontrado', code: 'WEBHOOK_NOT_FOUND' });
  return hook;
}

/**
 * GET /webhooks — Webhooks del usuario (el secreto nunca se devuelve completo)
 */
router.get('/', async (req, res) => {
  const hooks = await prisma.webhook.findMany({
    where: { userId: req.user.id },
    orderBy: { createdAt: 'asc' },
    select: webhookSelect,
  });
  res.json({ webhooks: hooks.map(serialize), events: WEBHOOK_EVENTS });
});

/**
 * POST /webhooks — Crear. Devuelve `secret` una sola vez.
 */
router.post('/', async (req, res) => {
  const parsed = createSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const count = await prisma.webhook.count({ where: { userId: req.user.id } });
  if (count >= MAX_WEBHOOKS_PER_USER) {
    return res.status(409).json({
      error: `Podés tener hasta ${MAX_WEBHOOKS_PER_USER} webhooks`,
      code: 'WEBHOOK_LIMIT',
    });
  }

  const business = await resolveOwnedBusiness(req, res, parsed.data.businessId);
  if (!business.ok) return;

  const { secret, data } = newSecret();
  const hook = await prisma.webhook.create({
    data: {
      userId: req.user.id,
      url: parsed.data.url,
      events: parsed.data.events,
      description: parsed.data.description || null,
      businessId: business.value ?? null,
      ...data,
    },
    select: webhookSelect,
  });
  invalidateWebhookCache(req.user.id);
  await audit(req, 'webhook.create', null, { webhookId: hook.id, url: hook.url });
  res.status(201).json({ ...serialize(hook), secret });
});

/**
 * PATCH /webhooks/:id — Editar / activar / desactivar
 */
router.patch('/:id', async (req, res) => {
  const hook = await loadOwned(req, res);
  if (!hook) return;
  const parsed = updateSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const business = await resolveOwnedBusiness(req, res, parsed.data.businessId);
  if (!business.ok) return;

  const { businessId: _b, ...rest } = parsed.data;
  const updated = await prisma.webhook.update({
    where: { id: hook.id },
    data: {
      ...rest,
      ...(business.value !== undefined && { businessId: business.value }),
      // Reactivarlo a mano limpia el contador de fallas
      ...(rest.active === true && { failureCount: 0, disabledReason: null }),
    },
    select: webhookSelect,
  });
  invalidateWebhookCache(req.user.id);
  await audit(req, 'webhook.update', null, { webhookId: hook.id });
  res.json(serialize(updated));
});

/**
 * DELETE /webhooks/:id
 */
router.delete('/:id', async (req, res) => {
  const hook = await loadOwned(req, res);
  if (!hook) return;
  await prisma.webhook.delete({ where: { id: hook.id } });
  invalidateWebhookCache(req.user.id);
  await audit(req, 'webhook.delete', null, { webhookId: hook.id, url: hook.url });
  res.json({ message: 'Webhook eliminado' });
});

/**
 * POST /webhooks/:id/rotate-secret — Nuevo secreto (el anterior deja de valer ya)
 */
router.post('/:id/rotate-secret', async (req, res) => {
  const hook = await loadOwned(req, res);
  if (!hook) return;
  const { secret, data } = newSecret();
  await prisma.webhook.update({ where: { id: hook.id }, data });
  await audit(req, 'webhook.rotate_secret', null, { webhookId: hook.id });
  res.json({ secret, secretHint: data.secretHint });
});

/**
 * POST /webhooks/:id/test — Envía un evento `ping` y devuelve el resultado
 */
router.post('/:id/test', async (req, res) => {
  const hook = await loadOwned(req, res);
  if (!hook) return;
  const delivery = await enqueue(
    hook,
    'ping',
    null,
    { message: 'Prueba de Centralita: si ves esto, el webhook funciona.' },
    { wait: true },
  );
  res.json(delivery);
});

const deliverySelect = {
  id: true,
  event: true,
  status: true,
  attempts: true,
  nextAttemptAt: true,
  responseStatus: true,
  error: true,
  durationMs: true,
  deliveredAt: true,
  createdAt: true,
};

/**
 * GET /webhooks/:id/deliveries — Últimas 50 entregas (?status=failed opcional)
 */
router.get('/:id/deliveries', async (req, res) => {
  const hook = await loadOwned(req, res);
  if (!hook) return;
  const status = ['pending', 'sending', 'success', 'failed'].includes(req.query.status)
    ? req.query.status
    : undefined;
  const deliveries = await prisma.webhookDelivery.findMany({
    where: { webhookId: hook.id, ...(status && { status }) },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: { ...deliverySelect, ...(req.query.payload === '1' && { payload: true }) },
  });
  res.json(deliveries);
});

/**
 * POST /webhooks/:id/deliveries/:deliveryId/redeliver — Reenviar
 */
router.post('/:id/deliveries/:deliveryId/redeliver', async (req, res) => {
  const hook = await loadOwned(req, res);
  if (!hook) return;
  const delivery = await prisma.webhookDelivery.findFirst({
    where: { id: req.params.deliveryId, webhookId: hook.id },
  });
  if (!delivery) {
    return res.status(404).json({ error: 'Entrega no encontrada', code: 'DELIVERY_NOT_FOUND' });
  }
  const result = await redeliver(delivery, hook);
  res.json(result);
});

export default router;
