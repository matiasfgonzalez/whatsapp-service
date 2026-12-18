/**
 * "Archivos compartidos" de una conversación: fotos y videos, documentos, enlaces y
 * mensajes destacados desde el panel. Lo eliminado para todos no aparece.
 */

export const SHARED_KINDS = ['media', 'docs', 'links', 'starred'];

// Enlaces escritos en un mensaje: http(s)://… o www.…
const LINK_RE = /\b(?:https?:\/\/|www\.)[^\s<>"'()]+[^\s<>"'().,;:!?]/gi;

/** Enlaces de un texto, sin repetir y como mucho `max` */
export function extractLinks(text, max = 5) {
  const found = [];
  for (const m of String(text ?? '').matchAll(LINK_RE)) {
    const url = /^www\./i.test(m[0]) ? `https://${m[0]}` : m[0];
    if (!found.includes(url)) found.push(url);
    if (found.length >= max) break;
  }
  return found;
}

/** Filtro de Prisma para cada tipo (además del chat) */
export function sharedWhere(kind) {
  const base = { revokedAt: null };
  switch (kind) {
    case 'media':
      return { ...base, hasMedia: true, type: { in: ['image', 'video'] } };
    case 'docs':
      return { ...base, hasMedia: true, type: 'document' };
    case 'links':
      return {
        ...base,
        OR: [
          { body: { contains: 'http://', mode: 'insensitive' } },
          { body: { contains: 'https://', mode: 'insensitive' } },
          { body: { contains: 'www.', mode: 'insensitive' } },
        ],
      };
    case 'starred':
      return { ...base, starredAt: { not: null } };
    default:
      return null;
  }
}

/** Lo que el panel necesita de cada uno (sin la ruta del archivo en el servidor) */
export function toSharedItem(m, kind) {
  return {
    id: m.id,
    chatId: m.chatId,
    type: m.type,
    direction: m.direction,
    timestamp: m.timestamp,
    mediaMime: m.mediaMime,
    mediaName: m.mediaName,
    mediaSize: m.mediaSize,
    mediaDuration: m.mediaDuration,
    // Ya está en el servidor: se puede mostrar la miniatura sin pedirla a WhatsApp
    cached: !!m.mediaFile,
    caption: m.body ? m.body.slice(0, 300) : '',
    ...(kind === 'links' && { links: extractLinks(m.body) }),
    ...(kind === 'starred' && { starredAt: m.starredAt, authorName: m.authorName ?? null }),
  };
}
