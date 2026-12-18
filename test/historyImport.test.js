import test from 'node:test';
import assert from 'node:assert/strict';
import { chatPatch, historyItems, normalizeUnread, splitKnown } from '../src/services/historyImport.js';
import { richResponseText } from '../src/services/messageStore.js';

const at = (min) => new Date(Date.UTC(2026, 0, 1, 12, min));
const wa = (key, min, extra = {}) => ({
  id: { _serialized: `${!!extra.fromMe}_549@c.us_${key}` },
  type: 'chat',
  fromMe: false,
  timestamp: at(min) / 1000,
  ...extra,
});
const item = (direction, min) => ({ direction, timestamp: at(min) });

test('historyItems: ordena, quita repetidos y descarta avisos y estados', () => {
  const items = historyItems([
    wa('BBBBBBBB', 5),
    wa('AAAAAAAA', 1),
    wa('BBBBBBBB', 5),
    wa('CCCCCCCC', 2, { type: 'e2e_notification' }),
    wa('DDDDDDDD', 3, { type: 'album' }),
    wa('EEEEEEEE', 4, { isStatus: true }),
    { type: 'chat' },
  ]);
  assert.deepEqual(items.map((i) => i.waMessageId.split('_')[2]), ['AAAAAAAA', 'BBBBBBBB']);
});

test('splitKnown: reconoce el mismo mensaje guardado con otro id de contacto', () => {
  const items = historyItems([wa('AAAAAAAA', 1), wa('BBBBBBBB', 2), wa('AAAAAAAA', 3, { fromMe: true })]);
  const { fresh, existing } = splitKnown(items, [{ id: 'm1', direction: 'in', waMessageId: 'false_77@lid_AAAAAAAA' }]);
  assert.deepEqual(existing.map((e) => e.stored.id), ['m1']);
  assert.deepEqual(fresh.map((i) => i.direction + i.waMessageId.split('_')[2]), ['inBBBBBBBB', 'outAAAAAAAA']);
});

const base = { chat: { lastMessageAt: at(10) }, preview: 'último', answeredByBot: false };

test('chatPatch: importar lo viejo no mueve la conversación ni suma no leídos', () => {
  const patch = chatPatch({ ...base, newest: item('in', 5), fresh: [item('in', 1), item('in', 5)], waUnread: 0 });
  assert.deepEqual(patch, { unreadCount: 0 });
});

test('chatPatch: lo que llegó con el servicio apagado la actualiza, la desarchiva y la saca de pospuestas', () => {
  const patch = chatPatch({ ...base, newest: item('in', 20), fresh: [item('in', 15), item('in', 20)], waUnread: 2 });
  assert.deepEqual(patch, { lastMessageAt: at(20), lastMessage: 'último', archived: false, snoozedUntil: null, unreadCount: 2 });
});

test('chatPatch: si respondió el bot, sigue esperando a una persona', () => {
  const bot = { ...base, answeredByBot: true, waUnread: 0 };
  assert.equal('unreadCount' in chatPatch({ ...bot, newest: item('out', 10), fresh: [] }), false);
  assert.deepEqual(chatPatch({ ...bot, newest: item('out', 12), fresh: [item('in', 11)] }).unreadCount, { increment: 1 });
});

test('chatPatch: si lo último es una respuesta desde el teléfono, deja de esperar y sale de pospuestas', () => {
  const reply = item('out', 16);
  const patch = chatPatch({ ...base, newest: reply, fresh: [item('in', 15), reply], waUnread: 1 });
  assert.deepEqual(patch, {
    lastMessageAt: at(16),
    lastMessage: 'último',
    archived: false,
    unreadCount: 0,
    markedUnread: false,
    snoozedUntil: null,
  });
  // Una respuesta vieja que recién se importa no cambia el estado actual
  const old = item('out', 5);
  assert.deepEqual(chatPatch({ ...base, newest: old, fresh: [old], waUnread: 1 }), { unreadCount: 1 });
  // Lo ya guardado (enviado desde el panel) tampoco cuenta como respuesta nueva
  assert.deepEqual(chatPatch({ ...base, newest: item('out', 16), fresh: [], waUnread: 1 }), {
    lastMessageAt: at(16),
    lastMessage: 'último',
    unreadCount: 1,
  });
});

test('normalizeUnread: -1 es “marcado como no leído”', () => {
  assert.deepEqual([-1, 0, 3, undefined].map(normalizeUnread), [1, 0, 3, 0]);
});

test('richResponseText: junta las partes y usa las secciones si no hay', () => {
  assert.equal(richResponseText({ richResponse: { fragments: [{ text: 'Hola' }, { type: 'x' }, { text: ' ' }, { text: 'Chau' }] } }), 'Hola\n\nChau');
  assert.equal(richResponseText({ unifiedResponse: { sections: [{ view_model: { primitive: { text: 'Uno' } } }, { view_model: {} }] } }), 'Uno');
  assert.equal(richResponseText({}), '');
});
