/**
 * Conversaciones fijadas: quedan arriba de la lista del panel, en el orden en que
 * se fijaron (la última primero). Es una marca del panel: no cambia nada en WhatsApp.
 */

/** Máximo de conversaciones fijadas por usuario (entre todas sus líneas). */
export const MAX_PINNED = 5;

/**
 * Traduce el cuerpo del PATCH a columnas. Fijar guarda la fecha (refijar no la
 * cambia), fijar una archivada la vuelve a la bandeja y archivar la desfija.
 * Posponer (`snoozedUntil`) la deja como no leída para que vuelva a "Esperando" a
 * esa hora; archivar quita la posposición.
 */
export function chatPatchData({ pinned, ...rest }, current = {}, now = new Date()) {
  const data = { ...rest };
  if (pinned !== undefined) {
    data.pinnedAt = pinned ? (current.pinnedAt ?? now) : null;
    if (pinned && rest.archived === undefined && current.archived) data.archived = false;
  }
  if (data.snoozedUntil) {
    data.unreadCount = Math.max(current.unreadCount ?? 0, 1);
    data.markedUnread = true;
    if (rest.archived === undefined && current.archived) data.archived = false;
  }
  if (data.archived === true) {
    data.pinnedAt = null;
    data.snoozedUntil = null;
  }
  return data;
}

/**
 * Filtro de "Esperando": con mensajes sin leer y sin una posposición vigente.
 * Va dentro de `AND` para no chocar con el `OR` de la búsqueda.
 */
export const waitingWhere = (now = new Date()) => ({
  unreadCount: { gt: 0 },
  AND: [{ OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }] }],
});

/** Filtro de pospuestas vigentes. */
export const snoozedWhere = (now = new Date()) => ({ snoozedUntil: { gt: now } });

/** true si el cambio ocupa un lugar nuevo entre las fijadas (hay que validar el límite). */
export function takesPinSlot(data, current = {}) {
  return data.pinnedAt != null && current.pinnedAt == null;
}
