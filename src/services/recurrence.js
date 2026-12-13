/**
 * Repeticiones de mensajes programados.
 *
 * Las ocurrencias se calculan en hora local de la zona horaria de la serie a
 * partir de la primera fecha (`seriesStart`): "todos los días a las 9" sigue
 * siendo a las 9 aunque cambie el horario de verano, y "mensual el 31" cae el
 * último día en los meses cortos y vuelve al 31 en los largos.
 *
 * Funciones puras: sin DB ni reloj implícito.
 */

export const RECURRENCES = ['daily', 'weekdays', 'weekly', 'monthly'];

export const RECURRENCE_LABELS = {
  daily: 'todos los días',
  weekdays: 'de lunes a viernes',
  weekly: 'todas las semanas',
  monthly: 'todos los meses',
};

const DAY_MS = 86_400_000;
const MAX_STEPS = 2000;

/** Componentes de fecha/hora locales de `date` en la zona `tz` */
export function zonedParts(date, tz) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    hourCycle: 'h23',
    year: 'numeric',
    month: 'numeric',
    day: 'numeric',
    hour: 'numeric',
    minute: 'numeric',
    second: 'numeric',
  }).formatToParts(date);
  const get = (type) => Number(parts.find((p) => p.type === type).value);
  return {
    year: get('year'),
    month: get('month'),
    day: get('day'),
    hour: get('hour') % 24,
    minute: get('minute'),
    second: get('second'),
  };
}

/** Diferencia (ms) entre la hora local de `tz` y UTC en el instante `date` */
function offsetAt(date, tz) {
  const p = zonedParts(date, tz);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - (date.getTime() - date.getMilliseconds());
}

/**
 * Instante UTC de una hora local en `tz`. Si la hora no existe (salto de
 * horario de verano) se corre hacia adelante; si existe dos veces, la primera.
 */
export function zonedTimeToUtc({ year, month, day, hour, minute, second = 0 }, tz) {
  const guess = Date.UTC(year, month - 1, day, hour, minute, second);
  const first = guess - offsetAt(new Date(guess), tz);
  // Segunda pasada: el offset puede ser otro en el instante corregido
  const retried = guess - offsetAt(new Date(first), tz);
  if (first === retried) return new Date(first);
  const matches = [first, retried].filter((ts) => {
    const p = zonedParts(new Date(ts), tz);
    return p.hour === hour && p.minute === minute && p.day === day;
  });
  // Hora repetida → la primera; hora inexistente → la posterior (hacia adelante)
  return new Date(matches.length ? Math.min(...matches) : Math.max(first, retried));
}

const daysInMonth = (year, month) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Fecha local (año/mes/día) desplazada `n` días, sin pasar por zonas horarias */
function addDays({ year, month, day }, n) {
  const d = new Date(Date.UTC(year, month - 1, day) + n * DAY_MS);
  return { year: d.getUTCFullYear(), month: d.getUTCMonth() + 1, day: d.getUTCDate() };
}

function addMonths({ year, month }, n, anchorDay) {
  const total = year * 12 + (month - 1) + n;
  const y = Math.floor(total / 12);
  const m = (total % 12) + 1;
  return { year: y, month: m, day: Math.min(anchorDay, daysInMonth(y, m)) };
}

const isWeekend = ({ year, month, day }) => {
  const dow = new Date(Date.UTC(year, month - 1, day)).getUTCDay();
  return dow === 0 || dow === 6;
};

/**
 * Próxima ocurrencia estrictamente posterior a `after`.
 *
 * @param {object} p
 * @param {'daily'|'weekdays'|'weekly'|'monthly'} p.recurrence
 * @param {Date} p.start   Primera ocurrencia de la serie (fija hora y día)
 * @param {Date} p.after   Se busca la primera ocurrencia > after
 * @param {string} p.timeZone
 * @param {Date|null} [p.until]  Última fecha permitida (inclusive)
 * @returns {Date|null}  null si la serie terminó o la regla no es válida
 */
export function nextOccurrence({ recurrence, start, after, timeZone, until = null }) {
  if (!RECURRENCES.includes(recurrence)) return null;
  const base = zonedParts(start, timeZone);
  const time = { hour: base.hour, minute: base.minute, second: base.second };
  const afterMs = after.getTime();

  const at = (date) => zonedTimeToUtc({ ...date, ...time }, timeZone);

  // Arrancar cerca de `after` para no recorrer años de ocurrencias pasadas
  const elapsedDays = Math.max(0, Math.floor((afterMs - start.getTime()) / DAY_MS));
  let next = null;

  if (recurrence === 'monthly') {
    const afterParts = zonedParts(after, timeZone);
    const monthsGap = (afterParts.year - base.year) * 12 + (afterParts.month - base.month);
    for (let k = Math.max(1, monthsGap - 1), i = 0; i < MAX_STEPS; k++, i++) {
      const candidate = at(addMonths(base, k, base.day));
      if (candidate.getTime() > afterMs) {
        next = candidate;
        break;
      }
    }
  } else {
    const step = recurrence === 'weekly' ? 7 : 1;
    const firstK = Math.max(1, Math.floor(elapsedDays / step) - 1);
    for (let k = firstK, i = 0; i < MAX_STEPS; k++, i++) {
      const date = addDays(base, k * step);
      if (recurrence === 'weekdays' && isWeekend(date)) continue;
      const candidate = at(date);
      if (candidate.getTime() > afterMs) {
        next = candidate;
        break;
      }
    }
  }

  if (!next) return null;
  if (until && next.getTime() > until.getTime()) return null;
  return next;
}

/**
 * Datos de la próxima ocurrencia de un mensaje programado repetitivo, o null
 * si no se repite o la serie terminó. No repite ocurrencias perdidas (servidor
 * caído): sigue desde `now`.
 */
export function nextScheduledItem(item, now = new Date(), defaultTimeZone = 'UTC') {
  if (!item.recurrence) return null;
  const start = item.seriesStart ?? item.sendAt;
  const after = new Date(Math.max(now.getTime(), item.sendAt.getTime()));
  const sendAt = nextOccurrence({
    recurrence: item.recurrence,
    start,
    after,
    timeZone: item.timeZone || defaultTimeZone,
    until: item.recurrenceUntil,
  });
  if (!sendAt) return null;
  return {
    businessId: item.businessId,
    to: item.to,
    body: item.body,
    sendAt,
    createdBy: item.createdBy,
    recurrence: item.recurrence,
    recurrenceUntil: item.recurrenceUntil,
    seriesId: item.seriesId ?? item.id,
    seriesStart: start,
    timeZone: item.timeZone,
  };
}
