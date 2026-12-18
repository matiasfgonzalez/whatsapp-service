import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import prisma from '../lib/prisma.js';
import bus from '../lib/events.js';
import { decryptApiKey } from '../lib/apiKeyHash.js';
import net from 'node:net';
import {
  SIGNATURE_HEADER,
  allowPrivateTargets,
  isPrivateAddress,
  safeLookup,
  signPayload,
} from '../lib/webhookSecurity.js';
import { resolveBusiness } from './messageStore.js';

/**
 * Webhooks salientes: cada evento suscripto se guarda como entrega (cola
 * persistente) y se envía por POST firmado. Si falla se reintenta con espera
 * creciente; tras varias fallas definitivas seguidas el webhook se desactiva.
 */

export const WEBHOOK_EVENTS = [
  'message.received',
  'message.sent',
  'message.status',
  'message.reaction',
  'message.edited',
  'message.revoked',
  'session.status',
];

// Espera antes de cada intento: inmediato, 30 s, 2 min, 10 min, 1 h, 6 h
export const BACKOFF_MS = [0, 30_000, 120_000, 600_000, 3_600_000, 21_600_000];
export const MAX_ATTEMPTS = BACKOFF_MS.length;
export const DISABLE_AFTER_FAILURES = 20;
export const MAX_WEBHOOKS_PER_USER = 10;
const TIMEOUT_MS = 10_000;
const TICK_MS = 10_000;
const BATCH = 20;
const RETENTION_MS = 30 * 24 * 3600 * 1000;
const CACHE_TTL_MS = 30_000;

// ─── Payloads ───────────────────────────────────────────

const pickMessage = (m) =>
  m && {
    id: m.id,
    waMessageId: m.waMessageId,
    direction: m.direction,
    type: m.type,
    body: m.body,
    timestamp: m.timestamp,
    status: m.status,
    source: m.source,
    hasMedia: m.hasMedia,
    mediaMime: m.mediaMime,
    mediaName: m.mediaName,
    mediaSize: m.mediaSize,
    latitude: m.latitude,
    longitude: m.longitude,
    author: m.author,
    authorName: m.authorName,
    authorPhone: m.authorPhone,
    quotedBody: m.quotedBody,
    quotedFromMe: m.quotedFromMe,
  };

const pickChat = (c) =>
  c && { id: c.id, waChatId: c.waChatId, name: c.name, phone: c.phone, isGroup: c.isGroup };

/**
 * Traduce un evento interno del bus al evento público del webhook.
 * @returns {{ event: string, data: object } | null}
 */
export function toWebhookEvent(evt) {
  const d = evt.data || {};
  switch (evt.type) {
    case 'message.new':
      return {
        event: d.message?.direction === 'in' ? 'message.received' : 'message.sent',
        data: { message: pickMessage(d.message), chat: pickChat(d.chat) },
      };
    case 'message.status':
      return { event: 'message.status', data: { waMessageId: d.waMessageId, status: d.status } };
    case 'message.updated':
      return updatedEvent(d);
    case 'session.status':
      return {
        event: 'session.status',
        data: { status: d.status, hasQR: !!d.hasQR, error: d.error ?? null },
      };
    default:
      return null;
  }
}

// Lo mínimo para ubicar un mensaje (sin su contenido)
const pickRef = (m) =>
  m && { id: m.id, waMessageId: m.waMessageId, direction: m.direction, type: m.type, timestamp: m.timestamp };

/** Reacción, edición o eliminación de un mensaje (`message.updated` con `change`) */
function updatedEvent(d) {
  const chat = pickChat(d.chat);
  switch (d.change?.kind) {
    case 'reaction':
      return {
        event: 'message.reaction',
        data: {
          message: pickRef(d.message),
          chat,
          // La que cambió (null si llegaron varias juntas al conectar) y cómo quedaron todas
          reaction: d.change.reaction ?? null,
          reactions: d.message?.reactions ?? [],
        },
      };
    case 'edit':
      return {
        event: 'message.edited',
        data: { message: { ...pickMessage(d.message), editedAt: d.message?.editedAt ?? null }, chat },
      };
    case 'revoke':
      // Sin el contenido: quien lo eliminó no quiere que se vea
      return {
        event: 'message.revoked',
        data: { message: { ...pickRef(d.message), revokedAt: d.message?.revokedAt ?? null }, chat },
      };
    default:
      return null;
  }
}

/** ¿El webhook recibe este evento de esta línea? (`businessId` interno) */
export function webhookMatches(hook, event, businessInternalId) {
  if (!hook.active) return false;
  if (event !== 'ping' && !hook.events.includes(event)) return false;
  return !hook.businessId || hook.businessId === businessInternalId;
}

/** Espera antes del intento número `attempt` (1 = primero) */
export const backoffFor = (attempt) => BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length) - 1] ?? 0;

// ─── Cache de webhooks activos por usuario ─────────────

const hooksCache = new Map(); // userId → { at, hooks }

export function invalidateWebhookCache(userId) {
  if (userId) hooksCache.delete(userId);
  else hooksCache.clear();
}

async function activeHooks(userId) {
  const cached = hooksCache.get(userId);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) return cached.hooks;
  const hooks = await prisma.webhook.findMany({
    where: { userId, active: true },
    select: { id: true, businessId: true, events: true, active: true },
  });
  hooksCache.set(userId, { at: Date.now(), hooks });
  return hooks;
}

// ─── Envío ──────────────────────────────────────────────

/** POST JSON sin seguir redirecciones, con DNS validado contra IPs internas */
export function postJson(url, body, headers, timeoutMs = TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    const target = new URL(url);
    // Con una IP literal Node no llama a `lookup`: se valida acá
    const host = target.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && isPrivateAddress(host) && !allowPrivateTargets()) {
      const err = new Error(`La URL apunta a una dirección interna (${host})`);
      err.code = 'WEBHOOK_PRIVATE_ADDRESS';
      return reject(err);
    }
    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(
      target,
      {
        method: 'POST',
        lookup: safeLookup,
        timeout: timeoutMs,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(body),
          'User-Agent': 'Centralita-Webhooks/1.0',
          ...headers,
        },
      },
      (res) => {
        // El cuerpo de la respuesta no interesa: se descarta
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
        res.on('error', reject);
      },
    );
    req.on('timeout', () => req.destroy(Object.assign(new Error('Tiempo de espera agotado (10 s)'), { code: 'TIMEOUT' })));
    req.on('error', reject);
    req.end(body);
  });
}

const errorText = (err) => {
  if (err.code === 'ENOTFOUND') return 'No se encontró el dominio';
  if (err.code === 'ECONNREFUSED') return 'Conexión rechazada';
  if (err.code === 'ECONNRESET') return 'La conexión se cortó';
  if (err.code === 'CERT_HAS_EXPIRED' || err.code?.startsWith?.('ERR_TLS') || err.code?.includes?.('CERT'))
    return `Certificado TLS inválido (${err.code})`;
  return (err.message || String(err)).slice(0, 300);
};

/**
 * Intenta una entrega. La reclama de forma atómica (pending → sending), así el
 * envío inmediato y el worker nunca mandan la misma dos veces.
 */
export async function deliver(deliveryId) {
  const claimed = await prisma.webhookDelivery.updateMany({
    where: { id: deliveryId, status: 'pending' },
    data: { status: 'sending', attempts: { increment: 1 } },
  });
  if (claimed.count === 0) return null;

  const delivery = await prisma.webhookDelivery.findUnique({
    where: { id: deliveryId },
    include: { webhook: true },
  });
  const hook = delivery.webhook;
  if (!hook.active && delivery.event !== 'ping') {
    return prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: { status: 'failed', error: 'El webhook está desactivado' },
    });
  }

  const body = JSON.stringify(delivery.payload);
  const started = Date.now();
  let status = null;
  let error = null;
  let retryable = true;
  try {
    const secret = decryptApiKey(hook.secretEncrypted);
    const res = await postJson(hook.url, body, {
      [SIGNATURE_HEADER]: signPayload(secret, body),
      'X-Centralita-Event': delivery.event,
      'X-Centralita-Delivery': delivery.id,
    });
    status = res.status;
    if (status < 200 || status >= 300) {
      error = `Respondió ${status}`;
      // Errores del cliente que no se arreglan reintentando (salvo 408 / 429)
      retryable = status >= 500 || status === 408 || status === 429;
    }
  } catch (err) {
    error = errorText(err);
    if (err.code === 'WEBHOOK_PRIVATE_ADDRESS') retryable = false;
  }
  const durationMs = Date.now() - started;

  if (!error) {
    const [updated] = await prisma.$transaction([
      prisma.webhookDelivery.update({
        where: { id: deliveryId },
        data: { status: 'success', responseStatus: status, error: null, durationMs, deliveredAt: new Date() },
      }),
      prisma.webhook.update({
        where: { id: hook.id },
        data: { failureCount: 0, lastDeliveryAt: new Date() },
      }),
    ]);
    return updated;
  }

  const attempts = delivery.attempts;
  if (retryable && attempts < MAX_ATTEMPTS && delivery.event !== 'ping') {
    return prisma.webhookDelivery.update({
      where: { id: deliveryId },
      data: {
        status: 'pending',
        responseStatus: status,
        error,
        durationMs,
        nextAttemptAt: new Date(Date.now() + backoffFor(attempts + 1)),
      },
    });
  }

  // Falla definitiva
  const updated = await prisma.webhookDelivery.update({
    where: { id: deliveryId },
    data: { status: 'failed', responseStatus: status, error, durationMs },
  });
  if (delivery.event !== 'ping') {
    const h = await prisma.webhook.update({
      where: { id: hook.id },
      data: { failureCount: { increment: 1 }, lastDeliveryAt: new Date() },
    });
    if (h.active && h.failureCount >= DISABLE_AFTER_FAILURES) {
      await prisma.webhook.update({
        where: { id: hook.id },
        data: {
          active: false,
          disabledReason: `Desactivado tras ${h.failureCount} entregas fallidas seguidas`,
        },
      });
      invalidateWebhookCache(hook.userId);
      console.warn(`⚠️  Webhook ${hook.id} desactivado por fallas repetidas`);
    }
  }
  return updated;
}

/** Crea una entrega y la intenta ya (sin esperar al worker) */
export async function enqueue(hook, event, businessId, data, { wait = false } = {}) {
  const id = crypto.randomUUID();
  await prisma.webhookDelivery.create({
    data: {
      id,
      webhookId: hook.id,
      event,
      payload: { id, event, createdAt: new Date().toISOString(), businessId, data },
    },
  });
  const attempt = deliver(id).catch((err) => console.error('❌ Webhook:', err.message));
  return wait ? attempt : id;
}

/** Reenvía una entrega existente como una nueva (mismo contenido) */
export async function redeliver(delivery, hook) {
  const { businessId = null, data = {} } = delivery.payload || {};
  return enqueue(hook, delivery.event, businessId, data, { wait: true });
}

// ─── Suscripción al bus + worker de reintentos ─────────

async function onEvent(evt) {
  const mapped = toWebhookEvent(evt);
  if (!mapped) return;
  try {
    const business = await resolveBusiness(evt.businessId);
    if (!business) return;
    const hooks = await activeHooks(business.userId);
    for (const hook of hooks) {
      if (webhookMatches(hook, mapped.event, business.id)) {
        await enqueue(hook, mapped.event, evt.businessId, mapped.data);
      }
    }
  } catch (err) {
    console.error('❌ Webhooks (encolar):', err.message);
  }
}

let timer = null;
let running = false;
let lastCleanup = 0;

async function processDue() {
  if (running) return;
  running = true;
  try {
    const due = await prisma.webhookDelivery.findMany({
      where: { status: 'pending', nextAttemptAt: { lte: new Date() } },
      orderBy: { nextAttemptAt: 'asc' },
      take: BATCH,
      select: { id: true },
    });
    await Promise.allSettled(due.map((d) => deliver(d.id)));

    if (Date.now() - lastCleanup > 3_600_000) {
      lastCleanup = Date.now();
      await prisma.webhookDelivery.deleteMany({
        where: { createdAt: { lt: new Date(Date.now() - RETENTION_MS) } },
      });
    }
  } catch (err) {
    console.error('❌ Webhooks (worker):', err.message);
  } finally {
    running = false;
  }
}

export function startWebhooks() {
  if (timer) return;
  // Entregas que quedaron a mitad por un reinicio vuelven a la cola
  prisma.webhookDelivery
    .updateMany({ where: { status: 'sending' }, data: { status: 'pending' } })
    .catch(() => {});
  bus.on('event', onEvent);
  timer = setInterval(processDue, TICK_MS);
  console.log('🪝 Webhooks salientes activos');
}

export function stopWebhooks() {
  clearInterval(timer);
  timer = null;
  bus.off('event', onEvent);
}
