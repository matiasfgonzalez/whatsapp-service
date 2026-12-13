import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isWithinBusinessHours,
  ruleMatches,
  safeRegexTest,
  checkRegexPattern,
  isValidTimeZone,
  pickRule,
  normalize,
} from '../src/services/automationRules.js';

const TZ = 'America/Argentina/Buenos_Aires'; // UTC-3, sin horario de verano
// 2026-12-14 es lunes. 12:00 UTC = 09:00 en Buenos Aires
const at = (iso) => new Date(iso);

test('normalize: minúsculas, sin acentos, tolera no-strings', () => {
  assert.equal(normalize('  ÁRBOL Ñandú '), 'arbol nandu');
  assert.equal(normalize(undefined), '');
  assert.equal(normalize(42), '');
});

test('isWithinBusinessHours: dentro y fuera del horario', () => {
  const hours = { days: [1, 2, 3, 4, 5], from: '09:00', to: '18:00', tz: TZ };
  assert.equal(isWithinBusinessHours(hours, at('2026-12-14T12:00:00Z')), true); // lun 09:00
  assert.equal(isWithinBusinessHours(hours, at('2026-12-14T11:59:00Z')), false); // lun 08:59
  assert.equal(isWithinBusinessHours(hours, at('2026-12-14T21:00:00Z')), false); // lun 18:00 (fin exclusivo)
  assert.equal(isWithinBusinessHours(hours, at('2026-12-13T15:00:00Z')), false); // domingo
});

test('isWithinBusinessHours: rango que cruza medianoche', () => {
  const night = { days: [0, 1, 2, 3, 4, 5, 6], from: '20:00', to: '02:00', tz: TZ };
  assert.equal(isWithinBusinessHours(night, at('2026-12-14T23:30:00Z')), true); // 20:30
  assert.equal(isWithinBusinessHours(night, at('2026-12-15T04:30:00Z')), true); // 01:30
  assert.equal(isWithinBusinessHours(night, at('2026-12-15T06:00:00Z')), false); // 03:00
});

test('isWithinBusinessHours: sin horario = siempre; tz inválida no rompe', () => {
  assert.equal(isWithinBusinessHours(null), true);
  const bad = { days: [1], from: '09:00', to: '18:00', tz: 'Marte/Olympus' };
  assert.doesNotThrow(() => isWithinBusinessHours(bad, at('2026-12-14T12:00:00Z')));
});

test('isValidTimeZone', () => {
  assert.equal(isValidTimeZone(TZ), true);
  assert.equal(isValidTimeZone('UTC'), true);
  assert.equal(isValidTimeZone('Marte/Olympus'), false);
  assert.equal(isValidTimeZone(''), false);
  assert.equal(isValidTimeZone(undefined), false);
});

test('ruleMatches: tipos de coincidencia', () => {
  const r = (matchType, extra = {}) => ({ name: 't', matchType, keywords: ['precio', 'costo'], ...extra });
  assert.equal(ruleMatches(r('any'), 'lo que sea'), true);
  assert.equal(ruleMatches(r('contains'), '¿Cuál es el PRECIO?'), true);
  assert.equal(ruleMatches(r('contains'), 'hola'), false);
  assert.equal(ruleMatches(r('exact'), ' Precio '), true);
  assert.equal(ruleMatches(r('exact'), 'precio final'), false);
  assert.equal(ruleMatches(r('starts_with'), 'Costo de envío'), true);
  assert.equal(ruleMatches(r('first_message'), 'hola', { isFirstMessage: true }), true);
  assert.equal(ruleMatches(r('first_message'), 'hola', { isFirstMessage: false }), false);
  assert.equal(ruleMatches(r('regex', { pattern: '^turno\\s+\\d+' }), 'Turno 12'), true);
  assert.equal(ruleMatches(r('unknown'), 'x'), false);
});

test('safeRegexTest corta backtracking catastrófico sin congelar el proceso', () => {
  const start = Date.now();
  const res = safeRegexTest('(a+)+$', `${'a'.repeat(40)}!`);
  assert.equal(res.timedOut, true);
  assert.equal(res.matched, false);
  assert.ok(Date.now() - start < 2000);
});

test('safeRegexTest: patrón inválido no lanza', () => {
  assert.deepEqual(safeRegexTest('(', 'x'), { matched: false, timedOut: false, invalid: true });
});

test('checkRegexPattern rechaza patrones peligrosos o inválidos', () => {
  assert.equal(checkRegexPattern('^(hola|buenas)'), null);
  assert.equal(checkRegexPattern('\\b(precio|costo)s?\\b'), null);
  assert.match(checkRegexPattern('(a+)+$'), /costosa/);
  assert.match(checkRegexPattern('(x+x+)+y'), /costosa/);
  assert.match(checkRegexPattern('('), /inválida/);
  assert.match(checkRegexPattern(''), /inválida/);
});

test('pickRule: prioridad, cooldown, grupos y horario', () => {
  const now = at('2026-12-14T12:00:00Z');
  const rules = [
    { id: 'a', name: 'a', matchType: 'contains', keywords: ['precio'], schedule: 'always', cooldownMinutes: 60, ignoreGroups: true },
    { id: 'b', name: 'b', matchType: 'any', keywords: [], schedule: 'always', cooldownMinutes: 0, ignoreGroups: false },
  ];
  const base = { isGroup: false, isFirstMessage: false, lastAutoReplyAt: null, now };
  assert.equal(pickRule(rules, { ...base, text: 'precio?' }).id, 'a');
  assert.equal(pickRule(rules, { ...base, text: 'hola' }).id, 'b');
  // En grupo la regla "a" se ignora
  assert.equal(pickRule(rules, { ...base, text: 'precio?', isGroup: true }).id, 'b');
  // Cooldown de "a" activo (respondió hace 10 min): cae en "b" (cooldown 0)
  const recent = new Date(now.getTime() - 10 * 60 * 1000);
  assert.equal(pickRule(rules, { ...base, text: 'precio?', lastAutoReplyAt: recent }).id, 'b');
  // Fuera de horario
  const outside = [{ ...rules[0], schedule: 'outside', businessHours: { days: [1], from: '09:00', to: '18:00', tz: TZ } }];
  assert.equal(pickRule(outside, { ...base, text: 'precio' }), null);
});

test('menús: las opciones solo responden con el menú abierto y sin cooldown', async () => {
  const { pickRule, nextMenuContext, FOLLOW_UP_WINDOW_MS } = await import('../src/services/automationRules.js');
  const base = { active: true, schedule: 'always', ignoreGroups: true, cooldownMinutes: 60, keywords: [] };
  const menu = { ...base, id: 'menu', name: 'Menú', matchType: 'any' };
  const ventas = { ...base, id: 'v', name: 'Ventas', matchType: 'exact', keywords: ['1'], afterRuleId: 'menu' };
  const otra = { ...base, id: 'x', name: 'No entendí', matchType: 'any', afterRuleId: 'menu' };
  const rules = [menu, ventas, otra];
  const now = new Date('2026-03-10T12:00:00Z');
  const justNow = new Date(now - 60_000);

  // Sin menú abierto: "1" cae en la regla común (que tiene cooldown)
  assert.equal(pickRule(rules, { text: '1', now })?.id, 'menu');
  assert.equal(pickRule(rules, { text: '1', now, lastAutoReplyAt: justNow }), null);
  // Con el menú abierto: la opción, aunque haya cooldown
  assert.equal(pickRule(rules, { text: '1', now, lastAutoReplyAt: justNow, lastAutoRuleId: 'menu' })?.id, 'v');
  assert.equal(pickRule(rules, { text: 'hola', now, lastAutoReplyAt: justNow, lastAutoRuleId: 'menu' })?.id, 'x');
  // Ventana vencida: el menú ya no está abierto
  const expired = new Date(now - FOLLOW_UP_WINDOW_MS - 1000);
  // …y el cooldown de 60 min de la regla común sigue corriendo
  assert.equal(pickRule(rules, { text: '1', now, lastAutoReplyAt: expired, lastAutoRuleId: 'menu' }), null);
  const old = new Date(now - 2 * 3600_000);
  assert.equal(pickRule(rules, { text: '1', now, lastAutoReplyAt: old, lastAutoRuleId: 'menu' })?.id, 'menu');
  // Bot en pausa: nada
  assert.equal(pickRule(rules, { text: '1', now, botPausedUntil: new Date(now.getTime() + 1000) }), null);
  assert.equal(pickRule(rules, { text: '1', now, botPausedUntil: new Date(now.getTime() - 1000) })?.id, 'menu');

  // Contexto: el menú queda abierto al responder con él o con una opción
  assert.equal(nextMenuContext(menu, rules), 'menu');
  assert.equal(nextMenuContext(ventas, rules), 'menu');
  // Una opción con sub-opciones pasa a ser el menú
  assert.equal(nextMenuContext(ventas, [...rules, { ...base, id: 'sub', afterRuleId: 'v' }]), 'v');
});
