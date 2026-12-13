import { hasTemplateVars } from '../lib/phone.js';

// Margen para buscar el mensaje enviado de un item interrumpido
const RECOVERY_WINDOW_MS = 2 * 60 * 1000;

/**
 * Filtro del mensaje que habría dejado un envío programado interrumpido:
 * saliente, con origen `schedule`, al mismo destino, desde que se reclamó el item.
 * Si el texto no tiene variables también tiene que coincidir (evita confundirlo
 * con otro programado al mismo contacto).
 */
export function interruptedMessageWhere(item) {
  const to = item.to;
  const digits = to.includes('@') ? null : to;
  return {
    businessId: item.businessId,
    direction: 'out',
    source: 'schedule',
    timestamp: { gte: new Date(item.updatedAt.getTime() - RECOVERY_WINDOW_MS) },
    chat: {
      OR: [
        { waChatId: to },
        ...(digits ? [{ phone: digits }, { waChatId: `${digits}@c.us` }] : []),
      ],
    },
    ...(!hasTemplateVars(item.body) && { body: item.body }),
  };
}
