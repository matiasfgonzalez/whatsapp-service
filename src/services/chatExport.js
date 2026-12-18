/**
 * Exportar una conversación a texto, como el "Exportar chat" de WhatsApp:
 * "18/12/2026, 10:15 - Ana: hola". Los adjuntos van como "[Foto]" con su texto,
 * lo eliminado para todos no se exporta (sólo el aviso) y las ediciones se marcan.
 */
import { MEDIA_LABEL } from './mediaStore.js';

export const DEFAULT_EXPORT_TZ = 'America/Argentina/Buenos_Aires';

/** Zona horaria IANA válida (la del navegador) o null. */
export function validTimeZone(tz) {
  if (typeof tz !== 'string' || !tz || tz.length > 64) return null;
  try {
    new Intl.DateTimeFormat('es-AR', { timeZone: tz });
    return tz;
  } catch {
    return null;
  }
}

/** "18/12/2026, 10:15" en la zona dada. */
export function exportDateFormatter(timeZone) {
  const fmt = new Intl.DateTimeFormat('es-AR', {
    timeZone,
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  return (date) => {
    const p = Object.fromEntries(fmt.formatToParts(date).map((x) => [x.type, x.value]));
    return `${p.day}/${p.month}/${p.year}, ${p.hour}:${p.minute}`;
  };
}

const phoneLabel = (digits) => (digits ? `+${digits}` : null);

/** Quién escribió: "Vos" en los salientes; en grupos, el participante. */
export function exportAuthor(m, { contactName, isGroup }) {
  if (m.direction === 'out') return 'Vos';
  if (!isGroup) return contactName;
  return m.authorName || phoneLabel(m.authorPhone) || phoneLabel(m.author?.split('@')[0]) || 'Participante';
}

/** Texto del mensaje para la exportación. */
export function exportText(m) {
  if (m.revokedAt || m.type === 'revoked') return 'Se eliminó este mensaje';
  const body = m.body?.trim() || '';
  if (m.type === 'vcard' || m.type === 'multi_vcard') {
    const name = /^FN[^:]*:(.+)$/m.exec(body)?.[1]?.trim();
    return `[${MEDIA_LABEL[m.type]}${name ? `: ${name}` : ''}]`;
  }
  const label = MEDIA_LABEL[m.type];
  let text;
  if (label) {
    const name = m.type === 'document' && m.mediaName ? `: ${m.mediaName}` : '';
    text = `[${label}${name}]${body ? ` ${body}` : ''}`;
  } else {
    text = body || '[Mensaje no compatible]';
  }
  return m.editedAt ? `${text} (editado)` : text;
}

export const exportLine = (m, ctx) => `${ctx.formatDate(m.timestamp)} - ${exportAuthor(m, ctx)}: ${exportText(m)}`;

/** Encabezado del archivo. */
export function exportHeader({ contactName, phone, lineName }, formatDate, now = new Date()) {
  const who = phone && contactName !== `+${phone}` ? `${contactName} (+${phone})` : contactName;
  return [
    `Conversación con ${who}`,
    `Línea: ${lineName}`,
    `Exportada el ${formatDate(now)} desde Centralita. Los adjuntos no se incluyen.`,
    '',
    '',
  ].join('\n');
}

/** "Chat con Ana.txt", sin caracteres que Windows o macOS no aceptan en un nombre. */
export function exportFilename(name) {
  const safe = String(name)
    .replace(/[\u0000-\u001f\u007f/\\:*?"<>|]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 80);
  return `Chat con ${safe || 'contacto'}.txt`;
}
