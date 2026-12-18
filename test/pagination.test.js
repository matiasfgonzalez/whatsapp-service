import { test } from 'node:test';
import assert from 'node:assert/strict';
import { afterCursor, encodeCursor, mergeNewest, mergeWhere, parseCursor } from '../src/lib/pagination.js';

const m = (id, min) => ({ id, timestamp: new Date(min * 60_000) });
const ids = (list) => list.map((x) => x.id);

test('mergeNewest mezcla varias líneas por fecha y corta en el límite', () => {
  const a = [m('a1', 90), m('a2', 50), m('a3', 10)];
  const b = [m('b1', 80), m('b2', 70)];
  assert.deepEqual(ids(mergeNewest([a, b], 4)), ['a1', 'b1', 'b2', 'a2']);
  assert.deepEqual(ids(mergeNewest([a, b], 10)), ['a1', 'b1', 'b2', 'a2', 'a3']);
  assert.deepEqual(ids(mergeNewest([a], 1)), ['a1']);
  assert.deepEqual(mergeNewest([], 5), []);
});

test('mergeNewest desempata por id, sin depender del orden de las líneas', () => {
  const a = [m('c', 5), m('a', 5)];
  const b = [m('d', 5), m('b', 5)];
  assert.deepEqual(ids(mergeNewest([a, b], 4)), ['d', 'c', 'b', 'a']);
  assert.deepEqual(ids(mergeNewest([b, a], 4)), ['d', 'c', 'b', 'a']);
});

test('el cursor va y vuelve, y acepta una fecha sola', () => {
  const date = new Date('2026-12-15T10:00:00.000Z');
  const id = '8f0c5d2e-1111-4222-8333-944455556666';
  assert.deepEqual(parseCursor(encodeCursor(date, id)), { date, id });
  assert.deepEqual(parseCursor('2026-12-15T10:00:00.000Z'), { date, id: null });
  for (const bad of ['', 'x', 'x_1', undefined, ['a'], null]) assert.equal(parseCursor(bad), null);
});

test('afterCursor ascendente: los más viejos primero', () => {
  const date = new Date('2026-12-18T10:00:00Z');
  assert.deepEqual(afterCursor({ date, id: null }, 'lastMessageAt', { ascending: true }), { lastMessageAt: { gt: date } });
  assert.deepEqual(afterCursor({ date, id: 'x' }, 'lastMessageAt', { ascending: true }), {
    lastMessageAt: { gte: date },
    AND: [{ OR: [{ lastMessageAt: { gt: date } }, { id: { gt: 'x' } }] }],
  });
});

test('afterCursor: sin cursor, solo fecha, y fecha con id', () => {
  const date = new Date(0);
  assert.deepEqual(afterCursor(null, 'timestamp'), {});
  assert.deepEqual(afterCursor({ date, id: null }, 'timestamp'), { timestamp: { lt: date } });
  assert.deepEqual(afterCursor({ date, id: 'x' }, 'lastMessageAt'), {
    lastMessageAt: { lte: date },
    AND: [{ OR: [{ lastMessageAt: { lt: date } }, { id: { lt: 'x' } }] }],
  });
});

test('mergeWhere suma los AND del cursor y del filtro sin pisarlos', () => {
  const filter = { unreadCount: { gt: 0 }, AND: [{ OR: [{ snoozedUntil: null }] }] };
  const cursor = afterCursor({ date: new Date('2026-12-19T10:00:00Z'), id: 'x' }, 'lastMessageAt');
  const where = mergeWhere({ ...filter }, cursor);
  assert.equal(where.AND.length, 2);
  assert.deepEqual(where.AND[0], filter.AND[0]);
  assert.deepEqual(where.AND[1], cursor.AND[0]);
  assert.deepEqual(where.lastMessageAt, cursor.lastMessageAt);
  assert.deepEqual(mergeWhere({ a: 1 }, {}), { a: 1 });
  assert.deepEqual(mergeWhere({ a: 1 }, { b: 2 }), { a: 1, b: 2 });
});

test('mergeWhere junta los rangos sobre un mismo campo (filtro de pospuestas + cursor)', () => {
  const now = new Date('2026-12-19T10:00:00Z');
  const at = new Date('2026-12-20T09:00:00Z');
  const where = mergeWhere({ snoozedUntil: { gt: now } }, afterCursor({ date: at, id: 'x' }, 'snoozedUntil', { ascending: true }));
  assert.deepEqual(where.snoozedUntil, { gt: now, gte: at });
  assert.equal(where.AND.length, 1);
  // Una fecha suelta o un valor simple se reemplazan, no se mezclan
  assert.deepEqual(mergeWhere({ d: now }, { d: at }), { d: at });
  assert.deepEqual(mergeWhere({ archived: false }, { archived: true }), { archived: true });
});
