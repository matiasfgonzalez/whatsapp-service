import prisma from '../lib/prisma.js';
import bus from '../lib/events.js';
import { renderTemplate } from '../lib/phone.js';
import whatsappManager from '../whatsapp/whatsappManager.js';
import { nextMenuContext, pickRule } from './automationRules.js';

export {
  MATCH_TYPES,
  SCHEDULES,
  isWithinBusinessHours,
  ruleMatches,
  scheduleAllows,
} from './automationRules.js';

// Cola por conversación: si un contacto manda varios mensajes seguidos, se evalúan
// de a uno, así el cooldown que deja la primera respuesta frena a las siguientes.
const chatQueues = new Map();

function runInChatQueue(chatId, task) {
  const prev = chatQueues.get(chatId) || Promise.resolve();
  const run = prev.catch(() => {}).then(task);
  chatQueues.set(chatId, run);
  run.finally(() => {
    if (chatQueues.get(chatId) === run) chatQueues.delete(chatId);
  }).catch(() => {});
  return run;
}

/**
 * Procesa un mensaje entrante y, si alguna regla coincide, responde automáticamente.
 * Solo se dispara UNA regla por mensaje (la de menor prioridad que coincida).
 */
async function handleIncoming(businessId, { message, chat }) {
  if (message.direction !== 'in') return;

  const business = await prisma.business.findUnique({
    where: { businessId },
    select: { id: true, automationsEnabled: true, active: true },
  });
  if (!business?.active || !business.automationsEnabled) return;

  const rules = await prisma.autoReplyRule.findMany({
    where: { businessId: business.id, active: true },
    orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
  });
  if (rules.length === 0) return;

  // Ignorar mensajes viejos que llegan al sincronizar historial
  if (Date.now() - new Date(message.timestamp).getTime() > 5 * 60 * 1000) return;

  // Leer el chat DENTRO de la cola: refleja el lastAutoReplyAt de la respuesta anterior
  const freshChat = await prisma.chat.findUnique({ where: { id: chat.id } });
  if (!freshChat) return;
  const previousCount = await prisma.message.count({
    where: { chatId: chat.id, id: { not: message.id } },
  });

  const rule = pickRule(rules, {
    text: message.body,
    isGroup: freshChat.isGroup,
    isFirstMessage: previousCount === 0,
    lastAutoReplyAt: freshChat.lastAutoReplyAt,
    lastAutoRuleId: freshChat.lastAutoRuleId,
    botPausedUntil: freshChat.botPausedUntil,
  });
  if (!rule) return;

  const text = renderTemplate(rule.response, {
    name: freshChat.name,
    phone: freshChat.phone,
  });

  // Reservar el cooldown (y el contexto de menú) antes de la pausa: si el envío falla se libera
  await prisma.chat.update({
    where: { id: freshChat.id },
    data: { lastAutoReplyAt: new Date(), lastAutoRuleId: nextMenuContext(rule, rules) },
  });

  // Pequeña pausa para que la respuesta no sea instantánea (más natural, menos riesgo)
  await new Promise((r) => setTimeout(r, 1500 + Math.random() * 2000));

  try {
    await whatsappManager.sendMessage(businessId, freshChat.waChatId, text, {
      source: 'automation',
    });
    await prisma.autoReplyRule.update({
      where: { id: rule.id },
      data: { timesTriggered: { increment: 1 }, lastTriggeredAt: new Date() },
    });
    await applyRuleActions(businessId, freshChat, rule);
    console.log(`🤖 Auto-respuesta "${rule.name}" enviada (${businessId})`);
  } catch (err) {
    await prisma.chat
      .update({
        where: { id: freshChat.id },
        data: {
          lastAutoReplyAt: freshChat.lastAutoReplyAt,
          lastAutoRuleId: freshChat.lastAutoRuleId,
        },
      })
      .catch(() => {});
    console.error(`❌ Auto-respuesta "${rule.name}" falló (${businessId}):`, err.message);
  }
}

/**
 * Acciones de la regla después de responder: etiqueta y pausa del bot
 * (derivar la conversación a una persona).
 */
async function applyRuleActions(businessId, chat, rule) {
  const data = {};
  if (rule.pauseMinutes > 0) {
    data.botPausedUntil = new Date(Date.now() + rule.pauseMinutes * 60 * 1000);
  }
  try {
    if (rule.addTagId) {
      await prisma.chatTag.createMany({
        data: [{ chatId: chat.id, tagId: rule.addTagId }],
        skipDuplicates: true,
      });
    }
    if (Object.keys(data).length) {
      await prisma.chat.update({ where: { id: chat.id }, data });
    }
    if (rule.addTagId || data.botPausedUntil) {
      // El panel refresca la conversación (etiqueta / bot en pausa)
      bus.publish('chat.updated', businessId, { chat: { id: chat.id } });
    }
  } catch (err) {
    console.error(`❌ Acciones de la regla "${rule.name}":`, err.message);
  }
}

export function startAutomationEngine() {
  bus.on('event', (evt) => {
    if (evt.type !== 'message.new') return;
    const chatId = evt.data?.chat?.id;
    if (!chatId) return;
    runInChatQueue(chatId, () => handleIncoming(evt.businessId, evt.data)).catch((err) =>
      console.error('❌ Error en motor de automatizaciones:', err.message),
    );
  });
  console.log('🤖 Motor de automatizaciones activo');
}
