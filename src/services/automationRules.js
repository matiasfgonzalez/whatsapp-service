import vm from 'node:vm';

/**
 * Lógica pura de las reglas automáticas (sin base de datos ni WhatsApp),
 * separada para poder testearla de forma aislada.
 */

export const MATCH_TYPES = [
  'any',
  'contains',
  'exact',
  'starts_with',
  'regex',
  'first_message',
];
export const SCHEDULES = ['always', 'inside', 'outside'];

export const DEFAULT_TZ = process.env.DEFAULT_TIMEZONE || 'America/Argentina/Buenos_Aires';

// Límites del motor de expresiones regulares (protección ante ReDoS)
export const REGEX_TIMEOUT_MS = 50;
export const REGEX_MAX_INPUT = 1000;

// Normaliza texto para comparar: minúsculas y sin acentos
export const normalize = (s) =>
  (typeof s === 'string' ? s : '')
    .toLowerCase()
    .normalize('NFD')
    .replaceAll(/[̀-ͯ]/g, '')
    .trim();

/**
 * ¿Es una zona horaria IANA válida? (ej. "America/Argentina/Buenos_Aires")
 */
export function isValidTimeZone(tz) {
  if (typeof tz !== 'string' || !tz) return false;
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

/**
 * ¿La fecha cae dentro del horario de atención?
 * businessHours: { days: [0..6] (0 = domingo), from: "09:00", to: "18:00", tz }
 * Una zona horaria inválida (datos viejos) cae en la zona por defecto en vez de romper.
 */
export function isWithinBusinessHours(businessHours, date = new Date()) {
  if (!businessHours) return true;
  const { days = [1, 2, 3, 4, 5], from = '09:00', to = '18:00' } = businessHours;
  const tz = isValidTimeZone(businessHours.tz) ? businessHours.tz : DEFAULT_TZ;

  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  }).formatToParts(date);

  const get = (type) => parts.find((p) => p.type === type)?.value;
  const weekday = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(get('weekday'));
  const hhmm = `${get('hour') === '24' ? '00' : get('hour')}:${get('minute')}`;

  if (!days.includes(weekday)) return false;
  // Soporta rangos que cruzan medianoche (ej: 20:00 → 02:00)
  return from <= to ? hhmm >= from && hhmm < to : hhmm >= from || hhmm < to;
}

// Contexto aislado donde se evalúan las regex del usuario con tiempo máximo:
// una expresión con backtracking catastrófico se corta en vez de congelar el servidor.
const regexContext = vm.createContext(Object.create(null));
const regexScript = new vm.Script("new RegExp(pattern, 'i').test(input)");

/**
 * Evalúa una regex del usuario con límite de tiempo y de largo de texto.
 * @returns {{ matched: boolean, timedOut: boolean, invalid: boolean }}
 */
export function safeRegexTest(pattern, text, { timeoutMs = REGEX_TIMEOUT_MS } = {}) {
  regexContext.pattern = String(pattern ?? '');
  regexContext.input = (typeof text === 'string' ? text : '').slice(0, REGEX_MAX_INPUT);
  try {
    const matched = regexScript.runInContext(regexContext, { timeout: timeoutMs }) === true;
    return { matched, timedOut: false, invalid: false };
  } catch (err) {
    const timedOut = err?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT';
    return { matched: false, timedOut, invalid: !timedOut };
  } finally {
    regexContext.input = '';
  }
}

// Textos diseñados para disparar backtracking catastrófico en patrones peligrosos
const REDOS_PROBES = [
  `${'a'.repeat(40)}!`,
  `${'1'.repeat(40)}x`,
  `${' '.repeat(40)}!`,
  `${'ab'.repeat(25)}!`,
];

/**
 * Valida una regex al crear/editar una regla.
 * @returns {string|null} mensaje de error o null si es válida
 */
export function checkRegexPattern(pattern) {
  if (typeof pattern !== 'string' || !pattern) return 'Expresión regular inválida';
  try {
    new RegExp(pattern, 'i');
  } catch {
    return 'Expresión regular inválida';
  }
  // Además de los textos genéricos, repetir los caracteres que usa el propio patrón
  const literals = [...new Set(pattern.toLowerCase().match(/[a-z0-9]/g) || [])].slice(0, 6);
  const probes = [...REDOS_PROBES, ...literals.map((c) => `${c.repeat(40)}\u0000`)];
  for (const probe of probes) {
    if (safeRegexTest(pattern, probe).timedOut) {
      return 'La expresión regular es demasiado costosa de evaluar. Simplificala (evitá cuantificadores anidados como (a+)+).';
    }
  }
  return null;
}

/**
 * Evalúa si una regla coincide con un texto entrante.
 */
export function ruleMatches(rule, text, { isFirstMessage = false } = {}) {
  const body = normalize(text);
  const keywords = (rule.keywords || []).map(normalize).filter(Boolean);

  switch (rule.matchType) {
    case 'any':
      return true;
    case 'first_message':
      return isFirstMessage;
    case 'contains':
      return keywords.some((k) => body.includes(k));
    case 'exact':
      return keywords.some((k) => body === k);
    case 'starts_with':
      return keywords.some((k) => body.startsWith(k));
    case 'regex': {
      const { matched, timedOut } = safeRegexTest(rule.pattern, text);
      if (timedOut) {
        console.warn(`⚠️  Regla "${rule.name}": la regex superó ${REGEX_TIMEOUT_MS}ms y se ignoró`);
      }
      return matched;
    }
    default:
      return false;
  }
}

export function scheduleAllows(rule, date = new Date()) {
  if (rule.schedule === 'always') return true;
  const inside = isWithinBusinessHours(rule.businessHours, date);
  return rule.schedule === 'inside' ? inside : !inside;
}

// Tiempo durante el que las opciones de un menú esperan la elección del contacto
export const FOLLOW_UP_WINDOW_MS = 30 * 60 * 1000;

/**
 * Elige la regla que responde. `rules` debe venir ordenado por prioridad ascendente.
 *
 * 1. Si el contacto acaba de recibir un menú (`lastAutoRuleId`, hace menos de
 *    30 min), primero se prueban las opciones de ese menú (`afterRuleId`), sin
 *    cooldown: son la respuesta a lo que se le preguntó.
 * 2. Si no, la primera regla común (sin `afterRuleId`) que coincida y cuyo
 *    cooldown haya pasado.
 *
 * Con el bot pausado en la conversación (`botPausedUntil` futuro) no responde nada.
 */
export function pickRule(
  rules,
  { text, isGroup, isFirstMessage, lastAutoReplyAt, lastAutoRuleId = null, botPausedUntil = null, now = new Date() },
) {
  if (botPausedUntil && new Date(botPausedUntil) > now) return null;

  const allowed = (r) => !(r.ignoreGroups && isGroup) && scheduleAllows(r, now);

  const menuOpen =
    lastAutoRuleId && lastAutoReplyAt && now - new Date(lastAutoReplyAt) < FOLLOW_UP_WINDOW_MS;
  if (menuOpen) {
    const option = rules.find(
      (r) => r.afterRuleId === lastAutoRuleId && allowed(r) && ruleMatches(r, text, { isFirstMessage }),
    );
    if (option) return option;
  }

  return (
    rules.find((r) => {
      if (r.afterRuleId) return false;
      if (!allowed(r)) return false;
      if (lastAutoReplyAt && now - new Date(lastAutoReplyAt) < r.cooldownMinutes * 60 * 1000) {
        return false;
      }
      return ruleMatches(r, text, { isFirstMessage });
    }) || null
  );
}

/**
 * Contexto de menú que queda después de responder con `rule`: si la regla
 * tiene opciones, el menú es ella; si es una opción, se sigue en su menú (el
 * contacto puede elegir otra); si no, ella misma.
 */
export function nextMenuContext(rule, rules) {
  if (rules.some((r) => r.afterRuleId === rule.id)) return rule.id;
  return rule.afterRuleId ?? rule.id;
}
