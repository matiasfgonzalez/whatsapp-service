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

    const relative = path.join(
      message.businessId,
      `${message.id}.${extensionFor(media.mimetype, media.filename)}`,
    );
    const abs = absoluteMediaPath(relative);
    await fs.promises.mkdir(path.dirname(abs), { recursive: true });
    await fs.promises.writeFile(abs, buffer);

    return prisma.message.update({
      where: { id: message.id },
      data: {
        mediaFile: relative,
        mediaMime: media.mimetype || message.mediaMime,
        mediaName: media.filename || message.mediaName,
        mediaSize: buffer.length,
      },
    });
  })().finally(() => inflight.delete(message.id));

  inflight.set(message.id, task);
  return task;
}
