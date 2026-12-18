import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chatPatchData, snoozedWhere, takesPinSlot, waitingWhere, MAX_PINNED } from '../src/services/chatPins.js';

const now = new Date('2026-12-19T10:00:00Z');
const before = new Date('2026-12-18T09:00:00Z');

test('fijar guarda la fecha y ocupa un lugar', () => {
  const data = chatPatchData({ pinned: true }, { pinnedAt: null }, now);
  assert.deepEqual(data, { pinnedAt: now });
  assert.equal(takesPinSlot(data, { pinnedAt: null }), true);
});

test('refijar conserva la fecha original y no ocupa otro lugar', () => {
  const current = { pinnedAt: before };
  const data = chatPatchData({ pinned: true }, current, now);
  assert.equal(data.pinnedAt, before);
  assert.equal(takesPinSlot(data, current), false);
});

test('desfijar limpia la fecha', () => {
  const data = chatPatchData({ pinned: false }, { pinnedAt: before }, now);
  assert.deepEqual(data, { pinnedAt: null });
  assert.equal(takesPinSlot(data, { pinnedAt: before }), false);
});

test('archivar desfija aunque se pida fijar en el mismo cambio', () => {
  assert.deepEqual(chatPatchData({ archived: true }, { pinnedAt: before }, now), {
    archived: true,
    pinnedAt: null,
    snoozedUntil: null,
  });
  const both = chatPatchData({ archived: true, pinned: true }, {}, now);
  assert.equal(both.pinnedAt, null);
  assert.equal(takesPinSlot(both, {}), false);
});

test('fijar una archivada la devuelve a la bandeja', () => {
  const data = chatPatchData({ pinned: true }, { archived: true, pinnedAt: null }, now);
  assert.deepEqual(data, { pinnedAt: now, archived: false });
});

test('los demás campos pasan sin cambios', () => {
  assert.deepEqual(chatPatchData({ name: 'Ana' }, {}, now), { name: 'Ana' });
  assert.equal(MAX_PINNED, 5);
});

test('posponer la deja como no leída (vuelve a Esperando a esa hora) y saca de archivadas', () => {
  const until = new Date('2026-12-19T13:00:00Z');
  assert.deepEqual(chatPatchData({ snoozedUntil: until }, { unreadCount: 0 }, now), {
    snoozedUntil: until,
    unreadCount: 1,
    markedUnread: true,
  });
  assert.equal(chatPatchData({ snoozedUntil: until }, { unreadCount: 3 }, now).unreadCount, 3);
  assert.equal(chatPatchData({ snoozedUntil: until }, { archived: true }, now).archived, false);
});

test('quitar la posposición no toca los no leídos; archivar la quita', () => {
  assert.deepEqual(chatPatchData({ snoozedUntil: null }, { unreadCount: 2 }, now), { snoozedUntil: null });
  assert.deepEqual(chatPatchData({ archived: true }, { snoozedUntil: now }, now), {
    archived: true,
    pinnedAt: null,
    snoozedUntil: null,
  });
});

test('waitingWhere excluye sólo las posposiciones vigentes', () => {
  assert.deepEqual(waitingWhere(now), {
    unreadCount: { gt: 0 },
    AND: [{ OR: [{ snoozedUntil: null }, { snoozedUntil: { lte: now } }] }],
  });
  assert.deepEqual(snoozedWhere(now), { snoozedUntil: { gt: now } });
});
