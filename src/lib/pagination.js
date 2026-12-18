/**
 * Paginación "del más nuevo al más viejo" con cursor (fecha, id).
 *
 * La fecha sola no alcanza: WhatsApp informa los mensajes con precisión de un segundo
 * y, si dos comparten fecha justo en el corte, el segundo se perdería al paginar.
 * El cursor es opaco para el cliente: `<fecha ISO>_<id>`. También se acepta una fecha
 * ISO sola ("anteriores a esta fecha").
 */
export const encodeCursor = (date, id) => `${date.toISOString()}_${id}`;

/** @returns {{ date: Date, id: string|null } | null} null si no es un cursor válido */
export function parseCursor(value) {
  if (typeof value !== 'string' || !value) return null;
  const cut = value.indexOf('_');
  const date = new Date(cut < 0 ? value : value.slice(0, cut));
  if (Number.isNaN(date.getTime())) return null;
  return { date, id: cut < 0 ? null : value.slice(cut + 1) };
}

/**
 * Condición de Prisma para seguir después del cursor, ordenando por `field` e id
 * descendentes (o ascendentes con `ascending`: "los más viejos primero").
 */
export function afterCursor(cursor, field, { ascending = false } = {}) {
  if (!cursor) return {};
  const past = ascending ? 'gt' : 'lt';
  if (!cursor.id) return { [field]: { [past]: cursor.date } };
  return {
    // Redundante con el OR, pero es lo que permite entrar directo por el índice
    [field]: { [ascending ? 'gte' : 'lte']: cursor.date },
    AND: [{ OR: [{ [field]: { [past]: cursor.date } }, { id: { [past]: cursor.id } }] }],
  };
}

/**
 * Suma condiciones a un `where` de Prisma sin pisar las listas `AND` de ninguno de los
 * dos (p. ej. el cursor y el filtro de "Esperando" usan `AND`), ni los rangos sobre un
 * mismo campo. Modifica y devuelve `where`.
 */
export function mergeWhere(where, extra) {
  const { AND: extraAnd, ...rest } = extra || {};
  // Dos condiciones sobre el mismo campo (`{ gt: ahora }` y `{ gte: cursor }`) se juntan
  const isRange = (v) => v && typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v);
  for (const [key, value] of Object.entries(rest)) {
    where[key] = isRange(where[key]) && isRange(value) ? { ...where[key], ...value } : value;
  }
  if (extraAnd?.length) where.AND = [...(where.AND || []), ...extraAnd];
  return where;
}

/**
 * Une varias listas de mensajes (cada una del más nuevo al más viejo) y devuelve los
 * `limit` más nuevos en total.
 * @template {{ timestamp: Date, id: string }} T
 * @param {T[][]} lists
 * @param {number} limit
 * @returns {T[]}
 */
export function mergeNewest(lists, limit) {
  if (lists.length === 1) return lists[0].slice(0, limit);
  const byId = (a, b) => (a.id < b.id ? 1 : -1);
  return lists
    .flat()
    .sort((a, b) => b.timestamp - a.timestamp || byId(a, b))
    .slice(0, limit);
}
