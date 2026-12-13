import express from 'express';
import { z } from 'zod';
import prisma from '../lib/prisma.js';
import { renderTemplate } from '../lib/phone.js';
import {
  MATCH_TYPES,
  SCHEDULES,
  ruleMatches,
  scheduleAllows,
  isValidTimeZone,
  checkRegexPattern,
} from '../services/automationRules.js';
import {
  BUSINESS_ID_REGEX,
  requireOwnership,
  sendValidationError,
  audit,
} from '../lib/routeHelpers.js';

const router = express.Router();

const hhmm = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'Hora inválida (HH:MM)');

const businessHoursSchema = z
  .object({
    days: z.array(z.number().int().min(0).max(6)).min(1, 'Elegí al menos un día'),
    from: hhmm,
    to: hhmm,
    tz: z
      .string()
      .refine(isValidTimeZone, 'Zona horaria inválida (ej. America/Argentina/Buenos_Aires)')
      .optional(),
  })
  .nullable();

const ruleSchema = z
  .object({
    businessId: z.string().regex(BUSINESS_ID_REGEX, 'businessId inválido'),
    name: z.string().trim().min(1, 'El nombre es obligatorio').max(100),
    active: z.boolean().default(true),
    matchType: z.enum(MATCH_TYPES),
    keywords: z.array(z.string().trim().min(1).max(100)).max(50).default([]),
    pattern: z.string().max(300).nullish(),
    response: z.string().trim().min(1, 'La respuesta es obligatoria').max(4096),
    schedule: z.enum(SCHEDULES).default('always'),
    businessHours: businessHoursSchema.optional(),
    cooldownMinutes: z.number().int().min(0).max(10080).default(60),
    ignoreGroups: z.boolean().default(true),
    priority: z.number().int().min(0).max(1000).default(0),
  })
  .superRefine((rule, ctx) => {
    if (['contains', 'exact', 'starts_with'].includes(rule.matchType) && !rule.keywords.length) {
      ctx.addIssue({ code: 'custom', path: ['keywords'], message: 'Agregá al menos una palabra clave' });
    }
    if (rule.matchType === 'regex') {
      const error = checkRegexPattern(rule.pattern);
      if (error) ctx.addIssue({ code: 'custom', path: ['pattern'], message: error });
    }
    if (rule.schedule !== 'always' && !rule.businessHours) {
      ctx.addIssue({
        code: 'custom',
        path: ['businessHours'],
        message: 'Definí el horario de atención',
      });
    }
  });

const serialize = (rule) => ({
  ...rule,
  businessId: rule.business?.businessId,
  business: undefined,
});

/**
 * GET /automations?businessId= — Reglas del usuario
 */
router.get('/', async (req, res) => {
  const { businessId } = req.query;
  const rules = await prisma.autoReplyRule.findMany({
    where: {
      business: {
        userId: req.user.id,
        active: true,
        ...(typeof businessId === 'string' && businessId && { businessId }),
      },
    },
    include: { business: { select: { businessId: true, name: true } } },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
  });
  res.json(rules.map((r) => ({ ...serialize(r), businessName: r.business.name })));
});

/**
 * POST /automations — Crear regla
 */
router.post('/', async (req, res) => {
  const parsed = ruleSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const business = await requireOwnership(parsed.data.businessId, req.user.id, res);
  if (!business) return;

  const { businessId, businessHours, ...data } = parsed.data;
  const rule = await prisma.autoReplyRule.create({
    data: { ...data, businessHours: businessHours ?? undefined, businessId: business.id },
    include: { business: { select: { businessId: true } } },
  });
  await audit(req, 'automation.create', businessId, { ruleId: rule.id });
  res.status(201).json(serialize(rule));
});

async function loadOwnedRule(req, res) {
  const rule = await prisma.autoReplyRule.findFirst({
    // Las reglas de líneas eliminadas no se pueden tocar
    where: { id: req.params.id, business: { userId: req.user.id, active: true } },
    include: { business: { select: { businessId: true } } },
  });
  if (!rule) res.status(404).json({ error: 'Regla no encontrada' });
  return rule;
}

/**
 * PATCH /automations/:id — Actualizar regla (parcial)
 */
router.patch('/:id', async (req, res) => {
  const existing = await loadOwnedRule(req, res);
  if (!existing) return;

  // Validar el resultado combinado para respetar las reglas cruzadas
  const merged = { ...serialize(existing), ...req.body, businessId: existing.business.businessId };
  const parsed = ruleSchema.safeParse(merged);
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const { businessId, businessHours, ...data } = parsed.data;
  const rule = await prisma.autoReplyRule.update({
    where: { id: existing.id },
    data: { ...data, businessHours: businessHours ?? undefined },
    include: { business: { select: { businessId: true } } },
  });
  await audit(req, 'automation.update', businessId, { ruleId: rule.id });
  res.json(serialize(rule));
});

/**
 * DELETE /automations/:id
 */
router.delete('/:id', async (req, res) => {
  const existing = await loadOwnedRule(req, res);
  if (!existing) return;
  await prisma.autoReplyRule.delete({ where: { id: existing.id } });
  await audit(req, 'automation.delete', existing.business.businessId, { ruleId: existing.id });
  res.json({ message: 'Regla eliminada' });
});

/**
 * POST /automations/test — Simula qué regla respondería a un texto (no envía nada)
 * Body: { businessId, text, isFirstMessage? }
 */
const testSchema = z.object({
  businessId: z.string().regex(BUSINESS_ID_REGEX, 'businessId inválido'),
  text: z.string().max(4096).default(''),
  isFirstMessage: z.boolean().default(false),
});

router.post('/test', async (req, res) => {
  const parsed = testSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);
  const { businessId, text, isFirstMessage } = parsed.data;
  const business = await requireOwnership(businessId, req.user.id, res);
  if (!business) return;

  const rules = await prisma.autoReplyRule.findMany({
    where: { businessId: business.id, active: true },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
  });

  const now = new Date();
  const evaluated = rules.map((r) => ({
    id: r.id,
    name: r.name,
    matches: ruleMatches(r, text, { isFirstMessage }),
    scheduleOk: scheduleAllows(r, now),
  }));

  const winner = rules.find((r, i) => evaluated[i].matches && evaluated[i].scheduleOk);

  res.json({
    automationsEnabled: business.automationsEnabled,
    rules: evaluated,
    match: winner
      ? {
          id: winner.id,
          name: winner.name,
          response: renderTemplate(winner.response, { name: 'Cliente', phone: '5491100000000' }),
        }
      : null,
  });
});

export default router;
