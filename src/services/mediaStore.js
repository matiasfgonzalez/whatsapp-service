import fs from 'fs';
import path from 'path';
import prisma from '../lib/prisma.js';

/**
 * Almacenamiento de adjuntos (imágenes, stickers, audios, videos, documentos).
 *
 * Los archivos se guardan en MEDIA_DIR/<business uuid>/<message uuid>.<ext> y la
 * ruta relativa queda en messages.media_file. WhatsApp borra los adjuntos de sus
 * servidores con el tiempo, así que conviene descargarlos apenas llegan.
 */

export const MEDIA_DIR = path.resolve(process.env.MEDIA_DIR || './media');
const MAX_BYTES = Number(process.env.MEDIA_MAX_MB || 32) * 1024 * 1024;

// Tipos que se descargan automáticamente al llegar (livianos y de consulta frecuente)
export const EAGER_TYPES = new Set(['image', 'sticker', 'audio', 'ptt']);

export const MEDIA_LABEL = {
  image: 'Foto',
  sticker: 'Sticker',
  audio: 'Audio',
  ptt: 'Nota de voz',
  video: 'Video',
  document: 'Documento',
  location: 'Ubicación',
  vcard: 'Contacto',
  multi_vcard: 'Contactos',
};

const EXT_BY_MIME = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/ogg': 'ogg',
  'audio/mpeg': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'video/mp4': 'mp4',
  'video/3gpp': '3gp',
  'application/pdf': 'pdf',
};

function extensionFor(mime, filename) {
  const fromName = filename && path.extname(filename).slice(1).toLowerCase();
  if (fromName && /^[a-z0-9]{1,8}$/.test(fromName)) return fromName;
  const base = (mime || '').split(';')[0].trim().toLowerCase();
  return EXT_BY_MIME[base] || base.split('/')[1]?.replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
}

/**
 * Guarda en disco el archivo de un mensaje (descargado o subido desde el panel)
 * y registra la ruta en la base.
 */
export async function storeMediaBuffer(message, buffer, mimetype, filename) {
  const relative = path.join(message.businessId, `${message.id}.${extensionFor(mimetype, filename)}`);
  const abs = absoluteMediaPath(relative);
  await fs.promises.mkdir(path.dirname(abs), { recursive: true });
  await fs.promises.writeFile(abs, buffer);

  return prisma.message.update({
    where: { id: message.id },
    data: {
      mediaFile: relative,
      mediaMime: mimetype || message.mediaMime,
      mediaName: filename || message.mediaName,
      mediaSize: buffer.length,
    },
  });
}

// ─── Envío de adjuntos ────────────────────────────────────

// Tamaño máximo de un archivo enviado desde el panel (WhatsApp corta en 16 MB las
// fotos, videos y audios; los documentos admiten más).
export const UPLOAD_MAX_BYTES = Number(process.env.MEDIA_UPLOAD_MAX_MB || 16) * 1024 * 1024;

// Formatos que WhatsApp muestra como foto / video / audio. El resto va como documento.
const SEND_AS_MEDIA = new Set([
  'image/jpeg',
  'image/png',
  'video/mp4',
  'video/3gpp',
  'audio/ogg',
  'audio/mpeg',
  'audio/mp4',
  'audio/aac',
  'audio/amr',
]);

/**
 * Nombre de archivo seguro para mostrar y guardar: sin rutas, sin caracteres de
 * control y con largo acotado.
 */
export function safeFilename(name) {
  const base = String(name || '')
    .split(/[\\/]/)
    .pop()
    .replaceAll(/[\u0000-\u001f\u007f<>:"|?*]/g, '')
    .trim();
  if (!base || base === '.' || base === '..') return 'archivo';
  if (base.length <= 120) return base;
  const ext = path.extname(base).slice(0, 12);
  return base.slice(0, 120 - ext.length) + ext;
}

/**
 * Cómo mandar un archivo según su tipo.
 * @returns {{ asDocument: boolean, kind: 'image'|'video'|'audio'|'document' }}
 */
export function sendModeFor(mimetype) {
  const mime = String(mimetype || '').split(';')[0].trim().toLowerCase();
  if (!SEND_AS_MEDIA.has(mime)) return { asDocument: true, kind: 'document' };
  return { asDocument: false, kind: mime.split('/')[0] };
}

export function absoluteMediaPath(relative) {
  const abs = path.resolve(MEDIA_DIR, relative);
  // Defensa ante rutas manipuladas: siempre dentro de MEDIA_DIR
  if (!abs.startsWith(MEDIA_DIR + path.sep)) throw new Error('Ruta de media inválida');
  return abs;
}

export function hasCachedFile(message) {
  if (!message.mediaFile) return false;
  try {
    return fs.existsSync(absoluteMediaPath(message.mediaFile));
  } catch {
    return false;
  }
}

const mediaError = (code, message) => Object.assign(new Error(message), { code });

// Descargas en curso por mensaje: evita bajar dos veces el mismo archivo
const inflight = new Map();

/**
 * Descarga el adjunto de un mensaje de whatsapp-web.js y lo guarda en disco.
 * @param {object} message registro de la tabla messages
 * @param {object} waMsg   Message de whatsapp-web.js (con downloadMedia())
 * @returns {Promise<object>} el registro actualizado
 */
export function downloadAndStore(message, waMsg) {
  if (inflight.has(message.id)) return inflight.get(message.id);

  const task = (async () => {
    let media;
    try {
      media = await waMsg.downloadMedia();
    } catch (err) {
      throw mediaError('MEDIA_UNAVAILABLE', `WhatsApp no entregó el archivo (${err.message}).`);
    }
    if (!media?.data) {
      throw mediaError(
        'MEDIA_UNAVAILABLE',
        'El archivo ya no está disponible en WhatsApp (puede haber vencido).',
      );
    }

    const buffer = Buffer.from(media.data, 'base64');
    if (buffer.length > MAX_BYTES) {
      throw mediaError('MEDIA_TOO_LARGE', 'El archivo supera el tamaño máximo permitido.');
    }
    return storeMediaBuffer(message, buffer, media.mimetype, media.filename);
  })().finally(() => inflight.delete(message.id));

  inflight.set(message.id, task);
  return task;
}

// ─── Retención ────────────────────────────────────────────

// Días que se conservan los adjuntos en disco. 0 = para siempre (por defecto).
// Al vencer se borra solo el archivo: el mensaje queda y, si WhatsApp todavía
// lo tiene, se vuelve a descargar cuando alguien lo abre.
export const MEDIA_RETENTION_DAYS = Number(process.env.MEDIA_RETENTION_DAYS || 0);
const SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

/**
 * Borra los archivos de `dir` con más de `days` días sin modificarse.
 * @returns {Promise<{ deleted: number, freedBytes: number, keptBytes: number }>}
 */
export async function sweepOldMedia({ days = MEDIA_RETENTION_DAYS, dir = MEDIA_DIR, now = Date.now() } = {}) {
  const result = { deleted: 0, freedBytes: 0, keptBytes: 0 };
  if (!(days > 0)) return result;
  const cutoff = now - days * 24 * 60 * 60 * 1000;

  const walk = async (current) => {
    let entries;
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch {
      return; // la carpeta todavía no existe
    }
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        // Fotos de perfil (avatarStore): se renuevan solas, no se borran por antigüedad
        if (current === dir && entry.name === 'avatars') continue;
        await walk(full);
        continue;
      }
      if (!entry.isFile()) continue;
      try {
        const stat = await fs.promises.stat(full);
        if (stat.mtimeMs < cutoff) {
          await fs.promises.unlink(full);
          result.deleted++;
          result.freedBytes += stat.size;
        } else {
          result.keptBytes += stat.size;
        }
      } catch {
        /* archivo en uso o ya borrado: se reintenta en la próxima pasada */
      }
    }
  };
  await walk(dir);
  return result;
}

let sweepTimer = null;

export function startMediaRetention() {
  if (sweepTimer || !(MEDIA_RETENTION_DAYS > 0)) return;
  const run = () =>
    sweepOldMedia()
      .then(({ deleted, freedBytes, keptBytes }) => {
        const mb = (b) => (b / 1024 / 1024).toFixed(1);
        console.log(
          `🧹 Adjuntos: ${deleted} archivo(s) de más de ${MEDIA_RETENTION_DAYS} días borrados (${mb(freedBytes)} MB); en disco: ${mb(keptBytes)} MB`,
        );
      })
      .catch((err) => console.error('❌ Error limpiando adjuntos:', err.message));
  setTimeout(run, 60_000).unref();
  sweepTimer = setInterval(run, SWEEP_INTERVAL_MS);
  sweepTimer.unref();
}

export function stopMediaRetention() {
  clearInterval(sweepTimer);
  sweepTimer = null;
}
