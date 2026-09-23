import prisma from '../lib/prisma.js';
import bus from '../lib/events.js';
import { renderTemplate } from '../lib/phone.js';
import whatsappManager from '../whatsapp/whatsappManager.js';

export const MATCH_TYPES = [
  'any',
  'contains',
  'exact',
  'starts_with',
  'regex',
  'first_message',
];
export const SCHEDULES = ['always', 'inside', 'outside'];

const DEFAULT_TZ = process.env.DEFAULT_TIMEZONE || 'America/Argentina/Buenos_Aires';

// Normaliza texto para comparar: minúsculas y sin acentos
const normalize = (s) =>
  (s || '')
    .toLowerCase()
    .normalize('NFD')
    .replaceAll(/[̀-ͯ]/g, '')
    .trim();

/**
 * ¿La fecha cae dentro del horario de atención?
 * businessHours: { days: [0..6] (0 = domingo), from: "09:00", to: "18:00", tz }
 */
export function isWithinBusinessHours(businessHours, date = new Date()) {
  if (!businessHours) return true;
  const { days = [1, 2, 3, 4, 5], from = '09:00', to = '18:00' } = businessHours;
  const tz = businessHours.tz || DEFAULT_TZ;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const hhmm = `${get('hour') === '24' ? '00' : get('hour')}:${get('minute')}`;

  if (!days.includes(weekday)) return false;
  // Soporta rangos que cruzan medianoche (ej: 20:00 → 02:00)
  return from <= to ? hhmm >= from && hhmm < to : hhmm >= from || hhmm < to;
}

/**
 * Evalúa si una regla coincide con un texto entrante.
 */
export function ruleMatches(rule, text, { isFirstMessage = false } = {}) {
  const body = normalize(text);
  const keywords = (rule.keywords || []).map(normalize).filter(Boolean);

  switch (rule.matchType) {
    case 'any':
      return true;
    case 'first_message':
      return isFirstMessage;
    case 'contains':
      return keywords.some((k) => body.includes(k));
    case 'exact':
      return keywords.some((k) => body === k);
    case 'starts_with':
      return keywords.some((k) => body.startsWith(k));
    case 'regex':
      try {
        return new RegExp(rule.pattern, 'i').test(text || '');
      } catch {
        return false;
      }
    default:
      return false;
  }
}

function scheduleAllows(rule, date) {
  if (rule.schedule === 'always') return true;
  const inside = isWithinBusinessHours(rule.businessHours, date);
  return rule.schedule === 'inside' ? inside : !inside;
}

/**
 * Procesa un mensaje entrante y, si alguna regla coincide, responde automáticamente.
 * Solo se dispara UNA regla por mensaje (la de menor prioridad que coincida).
 */
async function handleIncoming(businessId, { message, chat }) {
  if (message.direction !== 'in') return;

  const business = await prisma.business.findUnique({
    where: { businessId },
    select: { id: true, automationsEnabled: true },
  });
  if (!business?.automationsEnabled) return;

  const rules = await prisma.autoReplyRule.findMany({
    where: { businessId: business.id, active: true },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
  });
  if (rules.length === 0) return;

  // Ignorar mensajes viejos que llegan al sincronizar historial
  if (Date.now() - new Date(message.timestamp).getTime() > 5 * 60 * 1000) return;

  const freshChat = await prisma.chat.findUnique({ where: { id: chat.id } });
  const previousCount = await prisma.message.count({
    where: { chatId: chat.id, id: { not: message.id } },
  });

  const now = new Date();
  const rule = rules.find((r) => {
    if (r.ignoreGroups && freshChat.isGroup) return false;
    if (!scheduleAllows(r, now)) return false;
    if (
      freshChat.lastAutoReplyAt &&
      now - freshChat.lastAutoReplyAt < r.cooldownMinutes * 60 * 1000
    ) {
      return false;
    }
    return ruleMatches(r, message.body, { isFirstMessage: previousCount === 0 });
  });

  if (!rule) return;

  const text = renderTemplate(rule.response, {
    name: freshChat.name,
    phone: freshChat.phone,
  });

  // Pequeña pausa para que la respuesta no sea instantánea (más natural, menos riesgo)
  await new Promise((r) => setTimeout(r, 1500 + Math.random() * 2000));

  try {
    await whatsappManager.sendMessage(businessId, freshChat.waChatId, text, {
      source: 'automation',
    });
    await Promise.all([
      prisma.chat.update({
        where: { id: freshChat.id },
        data: { lastAutoReplyAt: new Date() },
      }),
      prisma.autoReplyRule.update({
        where: { id: rule.id },
        data: { timesTriggered: { increment: 1 }, lastTriggeredAt: new Date() },
      }),
    ]);
    console.log(`🤖 Auto-respuesta "${rule.name}" enviada (${businessId})`);
  } catch (err) {
    console.error(`❌ Auto-respuesta "${rule.name}" falló (${businessId}):`, err.message);
  }
}

export function startAutomationEngine() {
  bus.on('event', (evt) => {
    if (evt.type !== 'message.new') return;
    handleIncoming(evt.businessId, evt.data).catch((err) =>
      console.error('❌ Error en motor de automatizaciones:', err.message),
    );
  });
  console.log('🤖 Motor de automatizaciones activo');
}
