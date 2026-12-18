/**
 * Conversaciones fijadas: quedan arriba de la lista del panel, en el orden en que
 * se fijaron (la última primero). Es una marca del panel: no cambia nada en WhatsApp.
 */

/** Máximo de conversaciones fijadas por usuario (entre todas sus líneas). */
export const MAX_PINNED = 5;

/**
 * Traduce el cuerpo del PATCH a columnas. Fijar guarda la fecha (refijar no la
 * cambia), fijar una archivada la vuelve a la bandeja y archivar la desfija.
 */
export function chatPatchData({ pinned, ...rest }, current = {}, now = new Date()) {
  const data = { ...rest };
  if (pinned !== undefined) {
    data.pinnedAt = pinned ? (current.pinnedAt ?? now) : null;
    if (pinned && rest.archived === undefined && current.archived) data.archived = false;
  }
  if (data.archived === true) data.pinnedAt = null;
  return data;
}

/** true si el cambio ocupa un lugar nuevo entre las fijadas (hay que validar el límite). */
export function takesPinSlot(data, current = {}) {
  return data.pinnedAt != null && current.pinnedAt == null;
}
