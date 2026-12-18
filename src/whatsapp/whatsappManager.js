import fs from 'fs';
import path from 'path';
import pkg from 'whatsapp-web.js';
import qrcode from 'qrcode';
import prisma from '../lib/prisma.js';
import bus from '../lib/events.js';
import { BACKFILL_DAYS, backfillMedia, findMissingMedia } from '../services/mediaBackfill.js';
import { findUnsettledOutgoing, reconcileAcks } from '../services/ackSync.js';
import {
  AVATAR_REFRESH_HOURS,
  AvatarQueue,
  avatarVersion,
  downloadAvatar,
  isAvatarStale,
  removeAvatarFile,
  saveAvatarFile,
} from '../services/avatarStore.js';
import { normalizePhone, isWaChatId, hasTemplateVars, renderTemplate } from '../lib/phone.js';
import {
  saveWaMessage,
  updateAck,
  ackToStatus,
  setOutgoingStatus,
  recordFailedOutgoing,
  resolveBusiness,
  mergeLidChats,
  markAutomatedSend,
  serializeId,
} from '../services/messageStore.js';
import {
  EAGER_TYPES,
  downloadAndStore,
  hasCachedFile,
  storeMediaBuffer,
  sendModeFor,
} from '../services/mediaStore.js';
import { LineAuth, paintedQr, qrGate } from './webLogin.js';
import { toVoiceNote } from '../lib/voiceNote.js';
import {
  applyReaction,
  messagesWithReactions,
  normalizeReaction,
  replaceReactions,
  storedMessageIds,
} from '../services/reactions.js';
import { applyEdit, applyRevoke, editTime } from '../services/messageChanges.js';
import { importHistory, markReadFromPhone, normalizeUnread } from '../services/historyImport.js';

const { Client, MessageMedia } = pkg;

const SESSIONS_DIR = './sessions';

// Intervalo mínimo entre envíos de una misma sesión (anti-ban). Se suma un jitter aleatorio.
const SEND_MIN_INTERVAL_MS = Number(process.env.SEND_MIN_INTERVAL_MS || 1500);
const SEND_JITTER_MS = Number(process.env.SEND_JITTER_MS || 1000);

// Cuántas veces se renueva el QR (~20s c/u) antes de apagar la línea si nadie lo escanea.
// Evita dejar un Chromium generando QRs para siempre (p.ej. una sesión restaurada vencida).
const QR_MAX_RETRIES = Number(process.env.QR_MAX_RETRIES || 6);

// Cuánto se espera a que abra el navegador y cargue WhatsApp Web. La librería trae 30 s,
// que no alcanzan en el primer arranque con un disco lento o un servidor chico.
const START_TIMEOUT_MS = Number(process.env.START_TIMEOUT_MS || 120_000);
// Consulta del estado de entrega después de enviar (ver _settleLater)
const ACK_SETTLE_MS = Number(process.env.ACK_SETTLE_MS ?? 15_000);
// Al restaurar una línea vinculada, cuánto retener el QR que pide la librería antes de
// que WhatsApp Web lea la sesión guardada (ver qrGate)
const RESTORE_QR_HOLD_MS = Number(process.env.RESTORE_QR_HOLD_MS ?? 20_000);
// Reacciones que se revisan al conectar (las de los mensajes que WhatsApp Web tiene cargados)
const REACTION_SYNC_MAX = 400;

// Máximo de líneas abiertas a la vez en este servidor (cada una es un Chromium de
// 150–350 MB). 0 = sin límite. Protege al host de quedarse sin memoria.
const MAX_ACTIVE_SESSIONS = Number(process.env.MAX_ACTIVE_SESSIONS || 0);

// Reconexión automática ante caídas que no sean un logout del usuario
const MAX_RECONNECT_ATTEMPTS = 5;
const RECONNECT_DELAY_MS = 15_000;

/** Ni canales ni estados. */
const isConversation = (id) => !id.endsWith('@newsletter') && id !== 'status@broadcast';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Estados posibles de una sesión (lo que ve el dashboard):
 *   initializing → waiting_qr → connecting → connected
 *   disconnected (con `error` opcional) | not_found
 */
class WhatsAppManager {
  constructor() {
    this.clients = new Map(); // businessId → Client
    this.state = new Map(); // businessId → { status, qr, error, updatedAt }
    this.sendQueues = new Map(); // businessId → Promise (cadena de envíos)
    this.lastSendAt = new Map(); // businessId → timestamp
    this.reconnectAttempts = new Map(); // businessId → n
    this.manualStops = new Set(); // businessIds cerrados a propósito (no reconectar)
    this.lidToPhone = new Map(); // "businessId|xxx@lid" → "549...@c.us"
    this.backfilling = new Set(); // businessIds recuperando adjuntos
    this.syncing = new Set(); // businessIds poniéndose al día al conectar
    this.ackChecks = new Map(); // "businessId|chatId" → última conciliación de acks
    this.avatarQueues = new Map(); // businessId → { client, queue } fotos de perfil
    this.contactNames = new Map(); // "businessId|id" → nombre (quien reaccionó)
  }

  /**
   * WhatsApp identifica a algunos contactos con un id interno "@lid" en lugar del
   * número. Lo traduce al id con número ("@c.us") para que cada persona tenga una
   * sola conversación. Si no se puede resolver, devuelve el id original.
   */
  async canonicalChatId(businessId, waChatId) {
    if (!waChatId?.endsWith('@lid')) return waChatId;
    const cacheKey = `${businessId}|${waChatId}`;
    if (this.lidToPhone.has(cacheKey)) return this.lidToPhone.get(cacheKey);

    const client = this.clients.get(businessId);
    if (!client || !this.isConnected(businessId)) return waChatId;
    try {
      const [res] = await client.getContactLidAndPhone([waChatId]);
      const pn = res?.pn;
      if (pn && pn.endsWith('@c.us')) {
        this.lidToPhone.set(cacheKey, pn);
        return pn;
      }
    } catch {
      /* sin número visible (p.ej. privacidad en grupos): se deja el @lid */
    }
    return waChatId;
  }

  /** Opciones para saveWaMessage con la traducción @lid → número de esta sesión */
  _saveOpts(businessId, extra = {}) {
    return { ...extra, resolveChatId: (id) => this.canonicalChatId(businessId, id) };
  }

  /** Une chats duplicados (@lid + número) de una sesión. */
  async mergeDuplicateChats(businessId) {
    this._requireClient(businessId);
    return mergeLidChats(businessId, (id) => this.canonicalChatId(businessId, id));
  }

  // ─── Estado ─────────────────────────────────────────────

  _setState(businessId, patch) {
    const prev = this.state.get(businessId) || {};
    const next = { ...prev, ...patch, updatedAt: Date.now() };
    this.state.set(businessId, next);

    resolveBusiness(businessId)
      .then((b) =>
        bus.publish('session.status', businessId, {
          status: next.status,
          hasQR: !!next.qr,
          error: next.error || null,
          userId: b?.userId,
        }),
      )
      .catch(() => {});
  }

  getSessionStatus(businessId) {
    return this.state.get(businessId)?.status || 'not_found';
  }

  getSessionError(businessId) {
    return this.state.get(businessId)?.error || null;
  }

  isConnected(businessId) {
    return this.getSessionStatus(businessId) === 'connected';
  }

  getQR(businessId) {
    return this.state.get(businessId)?.qr || null;
  }

  // ─── Ciclo de vida ──────────────────────────────────────

  /**
   * Inicializa una sesión de WhatsApp. NO bloquea hasta que el navegador arranque:
   * devuelve inmediatamente y el progreso se informa por eventos (session.status).
   */
  async initSession(businessId) {
    const current = this.getSessionStatus(businessId);
    if (this.clients.has(businessId) && current !== 'disconnected') {
      return { message: 'La sesión ya existe', status: current };
    }

    if (
      MAX_ACTIVE_SESSIONS > 0 &&
      !this.clients.has(businessId) &&
      this.clients.size >= MAX_ACTIVE_SESSIONS
    ) {
      const err = new Error(
        `El servidor llegó al máximo de ${MAX_ACTIVE_SESSIONS} líneas abiertas. Apagá otra línea o pedí más capacidad.`,
      );
      err.code = 'SESSION_LIMIT';
      console.warn(`⚠️  ${businessId}: límite de sesiones alcanzado (${this.clients.size}/${MAX_ACTIVE_SESSIONS})`);
      throw err;
    }

    this.manualStops.delete(businessId);
    this._setState(businessId, { status: 'initializing', qr: null, error: null });
    const rssMb = Math.round(process.memoryUsage().rss / 1024 / 1024);
    console.log(`🧩 Iniciando ${businessId} (líneas abiertas: ${this.clients.size + 1}, memoria del proceso: ${rssMb} MB)`);

    // Con perfil guardado puede que ya esté vinculada: el primer QR se retiene un rato
    const restoring = fs.existsSync(path.join(SESSIONS_DIR, `session-${businessId}`));
    const client = new Client({
      authStrategy: new LineAuth({ clientId: businessId, dataPath: SESSIONS_DIR }),
      qrMaxRetries: QR_MAX_RETRIES,
      authTimeoutMs: START_TIMEOUT_MS,
      puppeteer: {
        headless: true,
        timeout: START_TIMEOUT_MS,
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
        ],
      },
    });

    this.clients.set(businessId, client);
    this._bindEvents(businessId, client, { qrHoldMs: restoring ? RESTORE_QR_HOLD_MS : 0 });

    client.initialize().catch(async (err) => {
      // Si se cerró a propósito mientras arrancaba (logout/eliminar), no es un error
      if (this.manualStops.has(businessId) && !this.clients.has(businessId)) return;
      const reason = err?.message || String(err); // la librería a veces lanza un texto
      const slow = /timeout|exceeded/i.test(reason);
      console.error(`❌ Error inicializando ${businessId}:`, reason);
      this._setState(businessId, {
        status: 'disconnected',
        qr: null,
        error: slow
          ? 'WhatsApp tardó demasiado en abrir. Se vuelve a intentar solo en unos segundos.'
          : `No se pudo iniciar WhatsApp: ${reason}`,
      });
      await this._destroyClient(businessId);
      // Sin esto, una línea ya vinculada quedaba caída tras un arranque lento del servidor
      this._scheduleReconnect(businessId);
    });

    return { message: 'Sesión inicializándose', status: 'initializing' };
  }

  _bindEvents(businessId, client, { qrHoldMs = 0 } = {}) {
    const latestQr = qrGate({ holdMs: qrHoldMs });
    client.on('qr', async (qr) => {
      try {
        if (!(await latestQr())) return;
        const qrImage = await qrcode.toDataURL(await paintedQr(client.pupPage, qr));
        // Mientras tanto pudo cerrarse la línea o escanearse el código
        if (this.clients.get(businessId) !== client) return;
        if (!['initializing', 'waiting_qr'].includes(this.getSessionStatus(businessId))) return;
        this._setState(businessId, { status: 'waiting_qr', qr: qrImage });
        console.log(`📲 QR generado para ${businessId}`);
      } catch (err) {
        console.error(`❌ Error generando QR para ${businessId}:`, err.message);
      }
    });

    client.on('authenticated', () => {
      console.log(`🔐 Autenticado: ${businessId}`);
      this._setState(businessId, { status: 'connecting', qr: null });
    });

    client.on('ready', async () => {
      console.log(`✅ WhatsApp listo para ${businessId}`);
      this.reconnectAttempts.delete(businessId);
      this._setState(businessId, { status: 'connected', qr: null, error: null });

      const phone = client.info?.wid?.user || null;
      prisma.business
        .update({
          where: { businessId },
          data: { phone, lastConnected: new Date() },
        })
        .catch(() => {});

      // Unir chats duplicados (@lid + número) y, si no hay chats, importar los recientes
      this.mergeDuplicateChats(businessId)
        .catch((err) => console.warn(`⚠️  No se pudieron unir chats de ${businessId}: ${err.message}`))
        .finally(() => {
          void this._syncOnReady(businessId, client);
          void this._reconcileAcks(businessId, client);
        });
    });

    client.on('auth_failure', (msg) => {
      console.error(`🚫 Fallo de autenticación para ${businessId}:`, msg);
      this.manualStops.add(businessId);
      this._setState(businessId, {
        status: 'disconnected',
        qr: null,
        error: 'La vinculación falló. Volvé a escanear el código QR.',
      });
      this._destroyClient(businessId);
    });

    client.on('disconnected', (reason) => {
      console.log(`❌ Desconectado ${businessId}: ${reason}`);
      const loggedOut = reason === 'LOGOUT' || reason === 'UNPAIRED';
      const qrExpired = /qr ?code/i.test(String(reason));
      let error = `Conexión perdida (${reason}).`;
      if (loggedOut) error = 'El dispositivo fue desvinculado desde el teléfono.';
      if (qrExpired) error = 'El código QR venció sin escanearse. Encendé la línea para generar uno nuevo.';

      this._setState(businessId, { status: 'disconnected', qr: null, error });
      this._destroyClient(businessId).then(() => {
        // Solo se reintenta ante caídas de conexión, no si el usuario no escaneó o desvinculó
        if (!loggedOut && !qrExpired) this._scheduleReconnect(businessId);
      });
    });

    // Persistir TODOS los mensajes (entrantes y salientes, incluso desde el celular)
    client.on('message_create', (msg) => {
      saveWaMessage(businessId, msg, this._saveOpts(businessId))
        .then((res) => {
          if (!res?.created) return;
          if (res.message.direction === 'in') {
            console.log(`📩 Mensaje recibido en ${businessId} de ${res.chat.name || res.chat.waChatId}`);
            // Si el contacto escribió, seguro vio lo anterior: corregir acks perdidos
            void this._reconcileAcks(businessId, client, res.chat.id);
          }
          // Fotos, stickers y audios se bajan al llegar: WhatsApp los borra de sus servidores con el tiempo
          if (res.message.hasMedia && EAGER_TYPES.has(res.message.type)) {
            const download = (message) =>
              downloadAndStore(message, msg).catch((err) =>
                console.warn(`⚠️  No se pudo descargar el adjunto ${message.id}: ${err.message}`),
              );
            if (res.message.direction === 'in') {
              download(res.message);
            } else {
              // Saliente: si se envió desde el panel el archivo ya se guarda solo;
              // se espera un poco y se baja solo si sigue faltando (enviado desde el teléfono)
              setTimeout(async () => {
                const fresh = await prisma.message
                  .findUnique({ where: { id: res.message.id } })
                  .catch(() => null);
                if (fresh && !hasCachedFile(fresh)) download(fresh);
              }, 8000).unref?.();
            }
          }
        })
        .catch((err) =>
          console.error(`❌ Error guardando mensaje (${businessId}):`, err.message),
        );
    });

    // Leído en el teléfono. La pausa deja guardar antes la respuesta del bot, que también lo marca
    client.on('unread_count', (chat) => {
      if (chat?.unreadCount !== 0) return;
      setTimeout(async () => {
        const id = await this.canonicalChatId(businessId, serializeId(chat.id));
        if (id) await markReadFromPhone(businessId, id).catch(() => {});
      }, 3000).unref?.();
    });

    client.on('message_ack', (msg, ack) => {
      updateAck(businessId, msg, ack).catch(() => {});
    });

    // Editado en el teléfono del contacto o en el nuestro. El evento también salta por otros
    // cambios del texto: sólo cuenta si WhatsApp lo marca como edición
    client.on('message_edit', (msg, newBody) => {
      const data = msg?._data || {};
      if (!(msg?.latestEditMsgKey || data.latestEditMsgKey)) return;
      const at = editTime(msg.latestEditSenderTimestampMs ?? data.latestEditSenderTimestampMs);
      applyEdit(businessId, serializeId(msg.id), newBody, at).catch((err) =>
        console.warn(`⚠️  Edición no guardada (${businessId}): ${err.message}`),
      );
    });

    client.on('message_revoke_everyone', (msg) => {
      applyRevoke(businessId, serializeId(msg?.id)).catch((err) =>
        console.warn(`⚠️  Eliminación no guardada (${businessId}): ${err.message}`),
      );
    });

    client.on('message_reaction', (reaction) => {
      this._onReaction(businessId, client, reaction).catch((err) =>
        console.warn(`⚠️  Reacción no guardada (${businessId}): ${err.message}`),
      );
    });

    client.on('error', (err) => {
      console.error(`💥 Error en cliente ${businessId}:`, err.message);
    });
  }

  /**
   * Al conectar: la primera vez importa los chats recientes; después, sólo los que tuvieron
   * actividad mientras el servicio estaba apagado. Al final busca los adjuntos que falten.
   */
  async _syncOnReady(businessId, client) {
    if (this.syncing.has(businessId)) return;
    this.syncing.add(businessId);
    const active = () => this.clients.get(businessId) === client && this.isConnected(businessId);
    try {
      const business = await resolveBusiness(businessId);
      if (!business) return;
      // Antes de la pausa: lo que entre en vivo mientras tanto no cuenta como último conocido
      const known = new Map(
        (
          await prisma.chat.findMany({
            where: { businessId: business.id },
            select: { waChatId: true, lastMessageAt: true, unreadCount: true },
          })
        ).map((c) => [c.waChatId, c]),
      );
      // Dar tiempo a que WhatsApp Web termine de cargar los chats
      await sleep(8000);
      if (!active()) return;
      if (!known.size) await this.syncRecentChats(businessId);
      else await this._catchUp(businessId, client, known);
      if (active()) await this._syncReactions(businessId, client);
      if (active()) await this._syncMessageChanges(businessId, client);
      if (active()) await this._backfillMedia(businessId, client);
    } catch (err) {
      console.warn(`⚠️  Sincronización al conectar ${businessId}: ${err.message}`);
    } finally {
      this.syncing.delete(businessId);
    }
  }

  /** Trae lo que pasó con el servicio apagado: mensajes nuevos y chats leídos en el teléfono. */
  async _catchUp(businessId, client, known) {
    const lastSeen = Math.max(...[...known.values()].map((c) => c.lastMessageAt?.getTime() ?? 0));
    const behind = [];
    for (const chat of await this._recentChatIds(client, 100)) {
      if (!isConversation(chat.id)) continue;
      const stored = known.get(await this.canonicalChatId(businessId, chat.id));
      // 2 s de margen: WhatsApp guarda la hora sin milisegundos
      if (chat.lastAt > (stored?.lastMessageAt?.getTime() ?? lastSeen) + 2000) behind.push(chat);
      else if (stored?.unreadCount) {
        // Lo marcado como no leído en el panel no se pisa: el teléfono no lo sabe
        await markReadFromPhone(businessId, stored.waChatId, normalizeUnread(chat.unreadCount), {
          keepMarked: true,
        });
      }
    }
    if (!behind.length) return;
    const r = await this._importChats(businessId, client, behind, 50);
    if (r.imported) {
      console.log(`📥 ${businessId}: ${r.imported} mensaje(s) de cuando estaba apagado, en ${behind.length} chat(s)`);
    }
  }

  _scheduleReconnect(businessId) {
    if (this.manualStops.has(businessId)) return;
    const attempts = (this.reconnectAttempts.get(businessId) || 0) + 1;
    if (attempts > MAX_RECONNECT_ATTEMPTS) {
      console.warn(`⚠️  ${businessId}: se agotaron los reintentos de reconexión`);
      return;
    }
    this.reconnectAttempts.set(businessId, attempts);
    const delay = RECONNECT_DELAY_MS * attempts;
    console.log(`🔁 Reconectando ${businessId} en ${delay / 1000}s (intento ${attempts})`);
    setTimeout(() => {
      if (!this.manualStops.has(businessId) && !this.clients.has(businessId)) {
        this.initSession(businessId).catch(() => {});
      }
    }, delay);
  }

  async _destroyClient(businessId) {
    const client = this.clients.get(businessId);
    this.clients.delete(businessId);
    this.sendQueues.delete(businessId);
    for (const key of this.lidToPhone.keys()) {
      if (key.startsWith(`${businessId}|`)) this.lidToPhone.delete(key);
    }
    if (client) {
      try {
        await client.destroy();
      } catch {
        /* ya estaba cerrado */
      }
    }
  }

  /**
   * Cierra la sesión y desvincula el dispositivo (requiere QR nuevo).
   */
  async logout(businessId) {
    const client = this.clients.get(businessId);
    this.manualStops.add(businessId);

    if (!client) {
      this.state.delete(businessId);
      const err = new Error('La línea no está iniciada');
      err.code = 'SESSION_NOT_FOUND';
      throw err;
    }

    try {
      await client.logout();
    } catch {
      /* ya desconectado */
    }
    await this._destroyClient(businessId);
    this._setState(businessId, { status: 'disconnected', qr: null, error: null });
    console.log(`🗑️ Sesión cerrada para ${businessId}`);
    return { message: 'Sesión cerrada correctamente' };
  }

  /**
   * Reinicia el navegador conservando la vinculación (no pide QR si sigue válida).
   */
  async restart(businessId) {
    this.manualStops.add(businessId);
    await this._destroyClient(businessId);
    return this.initSession(businessId);
  }

  /**
   * Olvida por completo una sesión: logout + borra la carpeta de autenticación.
   */
  async purge(businessId) {
    try {
      await this.logout(businessId);
    } catch {
      /* no estaba activa */
    }
    this.state.delete(businessId);
    const dir = path.join(SESSIONS_DIR, `session-${businessId}`);
    await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  /**
   * Al arrancar el servidor, reabre las sesiones que tienen autenticación guardada,
   * así no hay que escanear el QR después de cada deploy/reinicio.
   */
  async restoreSessions() {
    if (process.env.RESTORE_SESSIONS === 'false') return;

    const businesses = await prisma.business.findMany({
      where: { active: true },
      select: { businessId: true },
    });

    const restorable = businesses.filter((b) =>
      fs.existsSync(path.join(SESSIONS_DIR, `session-${b.businessId}`)),
    );

    if (restorable.length === 0) return;
    console.log(`♻️  Restaurando ${restorable.length} sesión(es)...`);

    // Secuencial y espaciado: cada sesión levanta un Chromium
    for (const { businessId } of restorable) {
      try {
        await this.initSession(businessId);
      } catch (err) {
        console.error(`❌ No se pudo restaurar ${businessId}:`, err.message);
      }
      await sleep(3000);
    }
  }

  async destroyAll() {
    for (const businessId of this.clients.keys()) this.manualStops.add(businessId);
    await Promise.allSettled(
      [...this.clients.keys()].map((id) => this._destroyClient(id)),
    );
    this.state.clear();
  }

  // ─── Envío ──────────────────────────────────────────────

  _requireClient(businessId) {
    const client = this.clients.get(businessId);
    if (!client) {
      const err = new Error('Sesión no encontrada. Iniciá la sesión primero.');
      err.code = 'SESSION_NOT_FOUND';
      throw err;
    }
    if (!this.isConnected(businessId)) {
      const err = new Error(
        `La sesión no está conectada (estado: ${this.getSessionStatus(businessId)}). Escaneá el QR primero.`,
      );
      err.code = 'SESSION_NOT_CONNECTED';
      throw err;
    }
    return client;
  }

  /**
   * Convierte un destino (número o chat id) en un chat id válido de WhatsApp.
   * Usa getNumberId() para validar que el número exista y resolver
   * variaciones de formato (p.ej. el "9" de celulares de Argentina).
   */
  async resolveChatId(businessId, to) {
    const client = this._requireClient(businessId);
    if (isWaChatId(to)) return to;

    const phone = normalizePhone(to);
    if (!phone) {
      const err = new Error(
        'Número de teléfono inválido. Usá código de país + número (ej: 5491112345678).',
      );
      err.code = 'INVALID_NUMBER';
      throw err;
    }

    const numberId = await client.getNumberId(phone);
    if (!numberId) {
      const err = new Error(`El número +${phone} no tiene una cuenta de WhatsApp.`);
      err.code = 'NOT_ON_WHATSAPP';
      throw err;
    }
    return numberId._serialized;
  }

  /**
   * Encola una tarea de envío para respetar un intervalo mínimo entre mensajes.
   */
  _enqueue(businessId, task) {
    const prev = this.sendQueues.get(businessId) || Promise.resolve();
    const run = prev
      .catch(() => {})
      .then(async () => {
        const last = this.lastSendAt.get(businessId) || 0;
        const wait =
          last + SEND_MIN_INTERVAL_MS + Math.random() * SEND_JITTER_MS - Date.now();
        if (wait > 0) await sleep(wait);
        try {
          return await task();
        } finally {
          this.lastSendAt.set(businessId, Date.now());
        }
      });
    this.sendQueues.set(businessId, run);
    return run;
  }

  /**
   * Envía un mensaje de texto.
   * @param {string} businessId
   * @param {string} to - número (con código de país) o chat id de WhatsApp
   * @param {string} message
   * @param {{ source?: string, quotedMessageId?: string }} [opts]
   */
  async sendMessage(businessId, to, message, { source = 'api', quotedMessageId } = {}) {
    const client = this._requireClient(businessId);
    const chatId = await this.resolveChatId(businessId, to);
    // Plantillas: {{nombre}}, {{telefono}}, {{fecha}} y {{hora}} se completan al enviar
    if (hasTemplateVars(message)) message = await this._renderForChat(businessId, chatId, message);

    return this._enqueue(businessId, async () => {
      const release =
        source === 'automation' || source === 'schedule'
          ? markAutomatedSend(businessId, chatId)
          : null;
      try {
        const result = await client.sendMessage(chatId, message, {
          ...(quotedMessageId && { quotedMessageId }),
        });
        const saved = await saveWaMessage(businessId, result, this._saveOpts(businessId, { source }));
        this._settleLater(businessId, client, result);
        return {
          id: result.id?.id,
          waMessageId: result.id?._serialized,
          to: chatId,
          chatId: saved?.chat?.id || null,
          messageId: saved?.message?.id || null,
          timestamp: result.timestamp,
        };
      } catch (err) {
        await recordFailedOutgoing(businessId, chatId, message, source, err.message).catch(
          () => {},
        );
        throw err;
      } finally {
        // Margen para un `message_create` que llegue tarde
        if (release) setTimeout(release, 10_000).unref?.();
      }
    });
  }

  /**
   * Envía un archivo (foto, video, audio o documento) con texto opcional.
   * El archivo se guarda enseguida en el servidor: no hace falta volver a bajarlo.
   * @param {{ buffer: Buffer, mimetype: string, filename: string }} file
   * @param {{ caption?: string, source?: string, quotedMessageId?: string }} [opts]
   */
  async sendMedia(businessId, to, file, { caption, source = 'api', quotedMessageId, voice = false } = {}) {
    // Primero el formato: un audio inválido es un error del pedido, esté o no la línea
    if (voice) file = toVoiceNote(file);
    const client = this._requireClient(businessId);
    const chatId = await this.resolveChatId(businessId, to);
    if (caption && hasTemplateVars(caption)) caption = await this._renderForChat(businessId, chatId, caption);

    const { asDocument } = voice ? { asDocument: false } : sendModeFor(file.mimetype);
    const media = new MessageMedia(file.mimetype, file.buffer.toString('base64'), file.filename);
    // Los documentos no admiten caption en todas las versiones: se manda igual (WhatsApp lo muestra)
    return this._enqueue(businessId, async () => {
      try {
        const result = await client.sendMessage(chatId, media, {
          ...(caption && !voice && { caption }),
          ...(asDocument && { sendMediaAsDocument: true }),
          // Nota de voz (micrófono y onda), no un archivo de audio
          ...(voice && { sendAudioAsVoice: true }),
          ...(quotedMessageId && { quotedMessageId }),
        });
        const saved = await saveWaMessage(businessId, result, this._saveOpts(businessId, { source }));
        this._settleLater(businessId, client, result);
        let message = saved?.message || null;
        if (message) {
          message = await storeMediaBuffer(message, file.buffer, file.mimetype, file.filename).catch(
            (err) => {
              console.warn(`⚠️  No se pudo guardar el adjunto enviado (${businessId}):`, err.message);
              return message;
            },
          );
          bus.publish('message.updated', businessId, {
            message,
            chatId: message.chatId,
            userId: (await resolveBusiness(businessId))?.userId,
          });
        }
        return {
          id: result.id?.id,
          waMessageId: result.id?._serialized,
          to: chatId,
          chatId: saved?.chat?.id || null,
          messageId: message?.id || null,
          timestamp: result.timestamp,
        };
      } catch (err) {
        const label = voice
          ? '[Nota de voz]'
          : `[Adjunto] ${caption ? `${file.filename}: ${caption}` : file.filename}`;
        await recordFailedOutgoing(businessId, chatId, label, source, err.message).catch(
          () => {},
        );
        throw err;
      }
    });
  }

  /** Completa las variables de plantilla con los datos del contacto, si se conoce. */
  async _renderForChat(businessId, chatId, text) {
    const business = await resolveBusiness(businessId);
    const chat = business
      ? await prisma.chat
          .findUnique({
            where: { businessId_waChatId: { businessId: business.id, waChatId: chatId } },
            select: { name: true, phone: true },
          })
          .catch(() => null)
      : null;
    const phone = chat?.phone || (chatId.endsWith('@c.us') ? chatId.split('@')[0] : null);
    return renderTemplate(text, { name: chat?.name, phone });
  }

  /**
   * Envía usando la primera sesión conectada del usuario.
   * @param {string[]} allowedBusinessIds
   */
  async sendMessageForUser(to, message, allowedBusinessIds, opts) {
    const businessId = allowedBusinessIds.find((id) => this.isConnected(id));
    if (!businessId) {
      const err = new Error(
        'No hay sesiones conectadas disponibles. Asegurate de que al menos una sesión haya escaneado el QR.',
      );
      err.code = 'NO_CONNECTED_SESSIONS';
      throw err;
    }
    const result = await this.sendMessage(businessId, to, message, opts);
    return { ...result, businessId };
  }

  /**
   * Marca un chat como leído en WhatsApp (tildes azules para el contacto).
   */
  async sendSeen(businessId, waChatId) {
    const client = this.clients.get(businessId);
    if (!client || !this.isConnected(businessId)) return false;
    try {
      await client.sendSeen(waChatId);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Importa el historial reciente de un chat desde WhatsApp a la DB.
   */
  async syncChatHistory(businessId, waChatId, limit = 50) {
    const client = this._requireClient(businessId);
    let messages;
    let unread;
    try {
      const chat = await client.getChatById(waChatId);
      unread = chat.unreadCount;
      messages = await chat.fetchMessages({ limit });
    } catch (err) {
      const e = new Error(`WhatsApp no devolvió el historial de este chat (${err.message}).`);
      e.code = 'SYNC_FAILED';
      throw e;
    }
    const { imported } = await importHistory(
      businessId,
      await this.canonicalChatId(businessId, waChatId),
      messages,
      { ...this._saveOpts(businessId), unread },
    );
    void this._syncReactions(businessId, client)
      .then(() => this._syncMessageChanges(businessId, client))
      .then(() => this._backfillMedia(businessId, client));
    return { imported, fetched: messages.length };
  }

  /**
   * Importa los chats más recientes (con su último mensaje) desde WhatsApp.
   * Útil la primera vez que se conecta una sesión, para no arrancar con el inbox vacío.
   */
  /**
   * Ids de los chats más recientes, leídos directo del Store de WhatsApp Web.
   * No usa getChats(): serializa TODOS los chats y un solo chat roto (ids @lid,
   * grupos sin metadata) hace fallar la llamada completa.
   */
  async _recentChatIds(client, max) {
    return client.pupPage.evaluate((limit) => {
      const col = window.require?.('WAWebCollections')?.Chat || window.Store?.Chat;
      const models = col?.getModelsArray?.() || [];
      return models
        .slice()
        .sort((a, b) => (b.t || 0) - (a.t || 0))
        .slice(0, limit)
        .map((c) => ({
          id: c.id?._serialized ?? c.id?.$1 ?? null,
          isGroup: !!c.groupMetadata || c.id?.server === 'g.us',
          unreadCount: c.unreadCount || 0,
          lastAt: (c.t || 0) * 1000,
        }))
        .filter((c) => c.id);
    }, max);
  }

  async syncRecentChats(businessId, { chats: maxChats = 30, messagesPerChat = 20 } = {}) {
    const client = this._requireClient(businessId);

    let targets;
    try {
      targets = (await this._recentChatIds(client, maxChats * 2))
        .filter((c) => !c.isGroup || c.unreadCount > 0)
        .filter((c) => isConversation(c.id))
        .slice(0, maxChats);
    } catch (err) {
      const e = new Error(`No se pudo leer la lista de chats de WhatsApp (${err.message}).`);
      e.code = 'SYNC_FAILED';
      throw e;
    }

    const { imported, failed } = await this._importChats(businessId, client, targets, messagesPerChat);
    const { merged } = await this.mergeDuplicateChats(businessId).catch(() => ({ merged: 0 }));
    console.log(
      `📥 Sync ${businessId}: ${targets.length} chats, ${imported} mensajes nuevos, ${failed} con error`,
    );
    return { chats: targets.length, imported, failed, merged };
  }

  /** Importa los últimos mensajes de varios chats, de a pocos a la vez. */
  async _importChats(businessId, client, targets, messagesPerChat) {
    const pending = [...targets];
    const total = { imported: 0, failed: 0 };
    const worker = async () => {
      for (let target = pending.shift(); target; target = pending.shift()) {
        try {
          const chat = await client.getChatById(target.id);
          const messages = await chat.fetchMessages({ limit: messagesPerChat });
          const waChatId = await this.canonicalChatId(businessId, target.id);
          const r = await importHistory(businessId, waChatId, messages, {
            ...this._saveOpts(businessId),
            unread: target.unreadCount,
          });
          total.imported += r.imported;
        } catch (err) {
          total.failed++;
          console.warn(`⚠️  No se pudo importar el chat ${target.id} (${businessId}): ${err.message}`);
        }
      }
    };
    await Promise.all([worker(), worker(), worker()]);
    return total;
  }

  /**
   * Vuelve a leer el estado de entrega de los salientes recientes no leídos (de un
   * chat o de toda la línea) por si se perdió un evento `message_ack`. Lee del
   * almacenamiento local de WhatsApp Web: no genera tráfico hacia WhatsApp.
   */
  /**
   * Red de seguridad para los acks: un rato después de enviar, se pregunta a WhatsApp el
   * estado del mensaje. En un grupo donde sólo está la línea (o un chat que no contesta)
   * nada más dispara la conciliación, y un evento perdido lo dejaba "pendiente" para siempre.
   */
  _settleLater(businessId, client, result, delayMs = ACK_SETTLE_MS) {
    const waMessageId = result?.id?._serialized;
    if (!waMessageId || !delayMs) return;
    setTimeout(async () => {
      if (this.clients.get(businessId) !== client || !this.isConnected(businessId)) return;
      try {
        const waMsg = await client.getMessageById(waMessageId);
        if (typeof waMsg?.ack === 'number' && waMsg.ack > 0) {
          await setOutgoingStatus(businessId, waMessageId, ackToStatus(waMsg.ack));
        }
      } catch {
        /* línea cerrándose: lo arregla la conciliación al conectar */
      }
    }, delayMs).unref?.();
  }

  /** Nombre de un contacto (agenda o perfil de WhatsApp), con caché. */
  async _contactName(businessId, client, id) {
    const key = `${businessId}|${id}`;
    if (this.contactNames.has(key)) return this.contactNames.get(key);
    let name = null;
    try {
      const contact = await client.getContactById(id);
      name = contact?.name || contact?.pushname || null;
    } catch {
      /* sin nombre: el panel muestra el número */
    }
    if (this.contactNames.size > 5000) this.contactNames.clear();
    this.contactNames.set(key, name);
    return name;
  }

  async _toStoredReaction(businessId, client, raw) {
    const reaction = normalizeReaction(raw);
    if (!reaction) return null;
    if (!reaction.fromMe) reaction.sender = await this.canonicalChatId(businessId, reaction.sender);
    return reaction;
  }

  /** Reacción en vivo (de un contacto, de un grupo o nuestra desde el teléfono) */
  async _onReaction(businessId, client, raw) {
    const reaction = await this._toStoredReaction(businessId, client, raw);
    if (!reaction) return;
    const opts = { describe: (id) => this._contactName(businessId, client, id) };
    const applied = await applyReaction(businessId, reaction, opts);
    // A un mensaje que acaba de llegar: se reintenta cuando ya esté guardado
    if (applied === null) {
      setTimeout(() => {
        if (this.clients.get(businessId) !== client) return;
        applyReaction(businessId, reaction, opts).catch(() => {});
      }, 4000).unref?.();
    }
  }

  /**
   * Trae las reacciones que cambiaron con el servicio apagado. Lee del almacenamiento local
   * de WhatsApp Web (no genera tráfico) los mensajes cargados que tienen reacciones, y los
   * que tenían alguna guardada por si se quitó.
   */
  async _syncReactions(businessId, client) {
    try {
      const stored = await messagesWithReactions(businessId);
      const found = await client.pupPage.evaluate(
        async (storedIds, max) => {
          const C = window.require('WAWebCollections');
          const had = new Set(storedIds);
          const idOf = (m) => m.id?._serialized ?? m.id?.$1 ?? null;
          const targets = C.Msg.getModelsArray()
            .filter((m) => m.hasReaction || had.has(idOf(m)))
            .slice(-max);
          const out = [];
          for (const m of targets) {
            const parent = idOf(m);
            if (!parent) continue;
            if (!m.hasReaction) {
              out.push({ parent, senders: [] });
              continue;
            }
            try {
              const r = await C.Reactions.find(m.id);
              if (!r) continue;
              const senders = r.reactions.serialize().flatMap((agg) => agg.senders || []);
              out.push({
                parent,
                senders: senders.map((x) => ({
                  msgKey: x.msgKey ?? x.id,
                  parentMsgKey: parent,
                  senderUserJid: x.senderUserJid,
                  reactionText: x.reactionText,
                  timestamp: x.timestamp,
                })),
              });
            } catch {
              /* sin datos de ese mensaje: se deja como está */
            }
          }
          return out;
        },
        stored,
        REACTION_SYNC_MAX,
      );
      const opts = { describe: (id) => this._contactName(businessId, client, id) };
      // Sólo los mensajes que están guardados (WhatsApp Web tiene cargados también otros)
      const saved = await storedMessageIds(businessId, found.map((f) => f.parent));
      let changed = 0;
      for (const item of found.filter((f) => saved.has(f.parent))) {
        if (this.clients.get(businessId) !== client) return;
        const current = [];
        for (const raw of item.senders) {
          const r = await this._toStoredReaction(businessId, client, raw);
          if (r) current.push(r);
        }
        if (await replaceReactions(businessId, item.parent, current, opts)) changed++;
      }
      if (changed) console.log(`😀 ${businessId}: reacciones actualizadas en ${changed} mensaje(s)`);
    } catch (err) {
      console.warn(`⚠️  Reacciones de ${businessId}: ${err.message}`);
    }
  }

  /**
   * Ediciones y eliminaciones que pasaron con el servicio apagado, entre los mensajes que
   * WhatsApp Web tiene cargados (almacenamiento local, sin tráfico).
   */
  async _syncMessageChanges(businessId, client) {
    try {
      const changed = await client.pupPage.evaluate(() => {
        const C = window.require('WAWebCollections');
        return C.Msg.getModelsArray()
          .filter((m) => m.type === 'revoked' || m.latestEditMsgKey)
          .map((m) => ({
            id: m.id?._serialized ?? m.id?.$1 ?? null,
            revoked: m.type === 'revoked',
            body: m.directPath ? m.caption || '' : m.body || '',
            editedAt: m.latestEditSenderTimestampMs ?? null,
          }))
          .filter((m) => m.id);
      });
      const saved = await storedMessageIds(businessId, changed.map((c) => c.id));
      let edits = 0;
      let revokes = 0;
      for (const c of changed.filter((x) => saved.has(x.id))) {
        if (this.clients.get(businessId) !== client) return;
        if (c.revoked) revokes += (await applyRevoke(businessId, c.id)) ? 1 : 0;
        else edits += (await applyEdit(businessId, c.id, c.body, editTime(c.editedAt))) ? 1 : 0;
      }
      if (edits || revokes) {
        console.log(`✏️  ${businessId}: ${edits} mensaje(s) editado(s) y ${revokes} eliminado(s) mientras estaba apagado`);
      }
    } catch (err) {
      console.warn(`⚠️  Ediciones de ${businessId}: ${err.message}`);
    }
  }

  async _reconcileAcks(businessId, client, chatId) {
    const key = `${businessId}|${chatId || '*'}`;
    const last = this.ackChecks.get(key) || 0;
    if (Date.now() - last < 15_000) return;
    this.ackChecks.set(key, Date.now());
    try {
      const business = await resolveBusiness(businessId);
      if (!business) return;
      const items = await findUnsettledOutgoing(business.id, { chatId });
      if (!items.length) return;
      const r = await reconcileAcks(items, {
        fetchStatus: async (id) => {
          const waMsg = await client.getMessageById(id);
          return typeof waMsg?.ack === 'number' ? ackToStatus(waMsg.ack) : null;
        },
        apply: (item, status) => setOutgoingStatus(businessId, item.waMessageId, status),
        isActive: () => this.clients.get(businessId) === client && this.isConnected(businessId),
      });
      if (r.updated) console.log(`✔️  ${businessId}: ${r.updated} estado(s) de entrega corregido(s)`);
    } catch (err) {
      console.warn(`⚠️  Conciliación de acks de ${businessId}: ${err.message}`);
    }
  }

  /**
   * Encola la consulta de foto de perfil de los chats que no la tienen o la tienen
   * vencida. Solo con la línea conectada; de a una y con tope por hora (avatarStore).
   * @param {Array<{ id: string, waChatId: string, avatarFile?: string|null, avatarCheckedAt?: Date|null, business: { businessId: string } }>} chats
   */
  queueAvatars(chats) {
    for (const chat of chats) {
      const businessId = chat.business?.businessId;
      if (!businessId || !chat.waChatId || !isAvatarStale(chat)) continue;
      const client = this.clients.get(businessId);
      if (!client || !this.isConnected(businessId)) continue;
      let entry = this.avatarQueues.get(businessId);
      if (entry?.client !== client) {
        entry = {
          client,
          queue: new AvatarQueue({
            refresh: (item) => this._refreshAvatar(businessId, client, item),
            isActive: () => this.clients.get(businessId) === client && this.isConnected(businessId),
          }),
        };
        this.avatarQueues.set(businessId, entry);
      }
      entry.queue.enqueue({ id: chat.id, waChatId: chat.waChatId, avatarFile: chat.avatarFile ?? null });
    }
  }

  async _refreshAvatar(businessId, client, chat) {
    let url;
    try {
      url = await Promise.race([
        client.getProfilePicUrl(chat.waChatId),
        sleep(10_000).then(() => {
          throw new Error('tiempo de espera agotado');
        }),
      ]);
    } catch (err) {
      // Error de la consulta: reintentar en una hora, no en cada listado
      await this._markAvatarRetry(chat.id);
      throw err;
    }
    if (this.clients.get(businessId) !== client) return;

    let avatarFile = null;
    if (url) {
      try {
        avatarFile = await saveAvatarFile(chat.id, await downloadAvatar(url), chat.avatarFile);
      } catch (err) {
        await this._markAvatarRetry(chat.id);
        console.warn(`⚠️  Foto de perfil de ${chat.id}: ${err.message}`);
        return;
      }
    } else if (chat.avatarFile) {
      await removeAvatarFile(chat.avatarFile); // la sacó o la hizo privada
    }

    const updated = await prisma.chat.update({
      where: { id: chat.id },
      data: { avatarFile, avatarCheckedAt: new Date() },
      select: { avatarFile: true, avatarCheckedAt: true, business: { select: { userId: true } } },
    });
    bus.publish('chat.avatar', businessId, {
      chatId: chat.id,
      avatarVersion: avatarVersion(updated),
      userId: updated.business.userId,
    });
  }

  /** Marca la consulta como hecha hace (renovación − 1 h): se reintenta en una hora. */
  _markAvatarRetry(chatId) {
    const at = new Date(Date.now() - Math.max(AVATAR_REFRESH_HOURS - 1, 0) * 60 * 60 * 1000);
    return prisma.chat.update({ where: { id: chatId }, data: { avatarCheckedAt: at } }).catch(() => {});
  }

  /** Recupera en segundo plano los adjuntos recientes que quedaron sin bajar. */
  async _backfillMedia(businessId, client) {
    if (!BACKFILL_DAYS || this.backfilling.has(businessId)) return;
    this.backfilling.add(businessId);
    try {
      const business = await prisma.business.findUnique({ where: { businessId }, select: { id: true } });
      if (!business) return;
      const items = await findMissingMedia(business.id);
      if (!items.length) return;
      console.log(`🖼️  ${businessId}: recuperando ${items.length} adjunto(s) sin descargar…`);
      const r = await backfillMedia(items, {
        fetchWaMessage: (id) => client.getMessageById(id).catch(() => null),
        download: downloadAndStore,
        isActive: () => this.clients.get(businessId) === client && this.isConnected(businessId),
      });
      console.log(
        `🖼️  ${businessId}: ${r.ok} recuperado(s), ${r.gone} ya no están en WhatsApp, ${r.failed} con error`,
      );
    } catch (err) {
      console.warn(`⚠️  Recuperación de adjuntos de ${businessId}: ${err.message}`);
    } finally {
      this.backfilling.delete(businessId);
    }
  }

  /**
   * Devuelve el registro con el adjunto descargado (lo baja de WhatsApp si hace falta).
   * @param {string} businessId
   * @param {object} message registro de la tabla messages
   */
  async ensureMedia(businessId, message) {
    if (hasCachedFile(message)) return message;
    const client = this._requireClient(businessId);
    let waMsg = null;
    try {
      waMsg = message.waMessageId ? await client.getMessageById(message.waMessageId) : null;
    } catch {
      /* se informa abajo */
    }
    if (!waMsg) {
      throw Object.assign(new Error('El mensaje ya no está disponible en WhatsApp.'), {
        code: 'MEDIA_UNAVAILABLE',
      });
    }
    return downloadAndStore(message, waMsg);
  }

  // ─── Información ────────────────────────────────────────

  async getContacts(businessId, search = '', limit = 50) {
    const client = this.clients.get(businessId);
    if (!client || !this.isConnected(businessId)) return null;

    const allContacts = await client.getContacts();

    // Solo contactos reales @c.us (excluir @lid, grupos, broadcast)
    let contacts = allContacts.filter(
      (c) =>
        !c.isGroup && c.id.server === 'c.us' && c.id.user && /^\d{7,15}$/.test(c.id.user),
    );

    // Deduplicar por número, priorizando el registro más completo
    const score = (x) => (x.name ? 4 : 0) + (x.pushname ? 2 : 0) + (x.isMyContact ? 1 : 0);
    const seen = new Map();
    for (const c of contacts) {
      const existing = seen.get(c.id.user);
      if (!existing || score(c) > score(existing)) seen.set(c.id.user, c);
    }
    contacts = [...seen.values()];

    if (search.trim()) {
      const q = search.trim().toLowerCase();
      contacts = contacts.filter(
        (c) =>
          c.name?.toLowerCase().includes(q) ||
          c.pushname?.toLowerCase().includes(q) ||
          c.id.user.includes(q),
      );
    }

    contacts.sort((a, b) => {
      if (a.isMyContact !== b.isMyContact) return a.isMyContact ? -1 : 1;
      const nameA = (a.name || a.pushname || a.id.user).toLowerCase();
      const nameB = (b.name || b.pushname || b.id.user).toLowerCase();
      return nameA.localeCompare(nameB);
    });

    const sliced = limit > 0 ? contacts.slice(0, limit) : contacts;

    return {
      total: contacts.length,
      count: sliced.length,
      contacts: sliced.map((c) => ({
        id: c.id.user,
        name: c.name || null,
        pushname: c.pushname || null,
        displayName: c.name || c.pushname || `+${c.id.user}`,
        isBusiness: c.isBusiness ?? false,
        isMyContact: c.isMyContact ?? false,
      })),
    };
  }

  async getProfileInfo(businessId) {
    const client = this.clients.get(businessId);
    if (!client || !this.isConnected(businessId)) return null;

    const info = client.info;
    if (!info) return null;

    let profilePicUrl = null;
    try {
      if (info.wid?._serialized) {
        profilePicUrl = await Promise.race([
          client.getProfilePicUrl(info.wid._serialized),
          sleep(3000).then(() => null),
        ]);
      }
    } catch {
      /* sin foto */
    }

    return {
      phone: info.wid?.user || null,
      name: info.pushname || null,
      platform: info.platform || null,
      profilePicUrl: profilePicUrl || null,
    };
  }

  listSessionsForUser(allowedBusinessIds) {
    return allowedBusinessIds
      .filter((id) => this.state.has(id))
      .map((businessId) => ({
        businessId,
        status: this.getSessionStatus(businessId),
        hasQR: !!this.getQR(businessId),
      }));
  }
}

export default new WhatsAppManager();
