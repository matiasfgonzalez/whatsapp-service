import fs from 'fs';
import path from 'path';
import { MEDIA_DIR } from './mediaStore.js';

/**
 * Fotos de perfil de las conversaciones.
 *
 * Pedir la foto a WhatsApp es una consulta a sus servidores, así que se hace con
 * cuidado: solo para los chats que el panel muestra, de a una por línea, con pausa,
 * un máximo por hora y renovando cada AVATAR_REFRESH_HOURS (7 días por defecto; 0
 * lo apaga). La imagen se guarda en el servidor porque las URLs de WhatsApp vencen.
 */
export const AVATAR_REFRESH_HOURS = Number(process.env.AVATAR_REFRESH_HOURS ?? 168);
export const AVATAR_DIR_NAME = 'avatars';
const AVATAR_MAX_BYTES = 1024 * 1024;
const AVATAR_TYPES = { 'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp' };

/** ¿Hay que (re)consultar la foto de este chat? */
export function isAvatarStale(chat, { now = Date.now(), hours = AVATAR_REFRESH_HOURS } = {}) {
  if (!(hours > 0)) return false;
  if (!chat.avatarCheckedAt) return true;
  return now - new Date(chat.avatarCheckedAt).getTime() > hours * 60 * 60 * 1000;
}

/** Solo se bajan fotos del CDN de WhatsApp por HTTPS. */
export function isAllowedAvatarUrl(url) {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && (u.hostname === 'whatsapp.net' || u.hostname.endsWith('.whatsapp.net'));
  } catch {
    return false;
  }
}

/** Versión pública de la foto (para invalidar la caché del navegador), o null si no tiene. */
export const avatarVersion = (chat) =>
  chat.avatarFile && chat.avatarCheckedAt ? new Date(chat.avatarCheckedAt).getTime() : null;

/**
 * Baja la imagen. Rechaza otros tipos y archivos de más de 1 MB.
 * @returns {Promise<{ buffer: Buffer, ext: string }>}
 */
export async function downloadAvatar(url, { fetchImpl = fetch, timeoutMs = 10_000 } = {}) {
  if (!isAllowedAvatarUrl(url)) throw new Error('URL de foto no permitida');
  const res = await fetchImpl(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const type = String(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
  const ext = AVATAR_TYPES[type];
  if (!ext) throw new Error(`Tipo de foto no admitido: ${type || 'desconocido'}`);
  const declared = Number(res.headers.get('content-length') || 0);
  if (declared > AVATAR_MAX_BYTES) throw new Error('Foto demasiado grande');
  const buffer = Buffer.from(await res.arrayBuffer());
  if (buffer.length > AVATAR_MAX_BYTES) throw new Error('Foto demasiado grande');
  if (!buffer.length) throw new Error('Foto vacía');
  return { buffer, ext };
}

/** Ruta relativa a MEDIA_DIR de la foto de un chat. */
export const avatarRelativePath = (chatId, ext) => path.join(AVATAR_DIR_NAME, `${chatId}.${ext}`);

/** Guarda la foto (escritura atómica) y borra la anterior si tenía otra extensión. */
export async function saveAvatarFile(chatId, { buffer, ext }, previous = null, dir = MEDIA_DIR) {
  if (!/^[\w-]+$/.test(chatId)) throw new Error('Chat inválido');
  const relative = avatarRelativePath(chatId, ext);
  const abs = path.join(dir, relative);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  const tmp = `${abs}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, buffer);
  await fs.promises.rename(tmp, abs);
  if (previous && previous !== relative) await removeAvatarFile(previous, dir);
  return relative;
}

export async function removeAvatarFile(relative, dir = MEDIA_DIR) {
  if (!relative?.startsWith(AVATAR_DIR_NAME)) return;
  const abs = path.resolve(dir, relative);
  if (!abs.startsWith(path.resolve(dir, AVATAR_DIR_NAME) + path.sep)) return;
  await fs.promises.unlink(abs).catch(() => {});
}

/**
 * Cola de consultas de una línea: de a una, sin repetir, con pausa y tope por hora.
 * Si la línea deja de estar activa se vacía (se reintenta la próxima vez que se pida).
 */
export class AvatarQueue {
  /**
   * @param {object} opts
   * @param {(item: object) => Promise<unknown>} opts.refresh
   * @param {() => boolean} [opts.isActive]
   * @param {number} [opts.delayMs] pausa mínima entre consultas
   * @param {number} [opts.jitterMs] pausa extra aleatoria
   * @param {number} [opts.maxPerHour]
   */
  constructor({ refresh, isActive = () => true, delayMs = 2500, jitterMs = 1500, maxPerHour = 60, now = Date.now, sleep }) {
    this.refresh = refresh;
    this.isActive = isActive;
    this.delayMs = delayMs;
    this.jitterMs = jitterMs;
    this.maxPerHour = maxPerHour;
    this.now = now;
    this.sleep = sleep || ((ms) => new Promise((r) => setTimeout(r, ms).unref?.()));
    this.pending = new Map(); // id → item
    this.recent = []; // timestamps de consultas de la última hora
    this.running = null;
    this.inflight = null;
  }

  /** Agrega un chat; devuelve false si ya estaba en la cola o se alcanzó el tope. */
  enqueue(item) {
    if (this.pending.has(item.id) || this.inflight === item.id) return false;
    if (!this._budgetLeft(this.pending.size + 1)) return false;
    this.pending.set(item.id, item);
    this.running ??= this._drain().finally(() => {
      this.running = null;
    });
    return true;
  }

  get size() {
    return this.pending.size;
  }

  /** ¿Entran `extra` consultas más en la última hora? */
  _budgetLeft(extra = 1) {
    const hourAgo = this.now() - 60 * 60 * 1000;
    this.recent = this.recent.filter((t) => t > hourAgo);
    return this.recent.length + extra <= this.maxPerHour;
  }

  async _drain() {
    let first = true;
    while (this.pending.size) {
      if (!this.isActive() || !this._budgetLeft()) {
        this.pending.clear();
        return;
      }
      if (!first) await this.sleep(this.delayMs + Math.floor(Math.random() * this.jitterMs));
      first = false;
      const [id, item] = this.pending.entries().next().value;
      this.pending.delete(id);
      this.recent.push(this.now());
      this.inflight = id;
      try {
        await this.refresh(item);
      } catch {
        /* se reintenta cuando vuelva a pedirse */
      } finally {
        this.inflight = null;
      }
    }
  }
}
