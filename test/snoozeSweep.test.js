import { test } from 'node:test';
import assert from 'node:assert/strict';
import { wakeSnoozed } from '../src/services/snoozeSweep.js';

const now = new Date('2026-12-19T12:00:00Z');

function fakeDb(chats) {
  return {
    chat: {
      findMany: async ({ where }) =>
        chats
          .filter((c) => c.snoozedUntil && c.snoozedUntil <= where.snoozedUntil.lte)
          .map(({ id, name, phone, business }) => ({ id, name, phone, business })),
      updateMany: async ({ where, data }) => {
        let count = 0;
        for (const c of chats) {
          if (where.id.in.includes(c.id) && c.snoozedUntil && c.snoozedUntil <= where.snoozedUntil.lte) {
            Object.assign(c, data);
            count++;
          }
        }
        return { count };
      },
    },
  };
}

test('despierta sólo las vencidas, borra la marca y avisa a su dueño', async () => {
  const business = { businessId: 'linea-1', userId: 'u1' };
  const chats = [
    { id: 'a', name: 'Ana', phone: '1', business, snoozedUntil: new Date('2026-12-19T11:59:00Z') },
    { id: 'b', name: 'Beto', phone: '2', business, snoozedUntil: new Date('2026-12-19T13:00:00Z') },
    { id: 'c', name: 'Caro', phone: '3', business, snoozedUntil: null },
  ];
  const events = [];
  const woke = await wakeSnoozed({ db: fakeDb(chats), now, publish: (...e) => events.push(e) });
  assert.equal(woke, 1);
  assert.equal(chats[0].snoozedUntil, null);
  assert.ok(chats[1].snoozedUntil);
  assert.deepEqual(events, [['chat.snooze_ended', 'linea-1', { chat: { id: 'a', name: 'Ana', phone: '1' }, userId: 'u1' }]]);
  // Una segunda pasada no repite el aviso
  assert.equal(await wakeSnoozed({ db: fakeDb(chats), now, publish: (...e) => events.push(e) }), 0);
  assert.equal(events.length, 1);
});
