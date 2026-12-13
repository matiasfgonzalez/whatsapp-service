import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interruptedMessageWhere } from '../src/services/scheduleRecovery.js';

const base = { businessId: 'b', to: '5491112345678', body: 'Hola', updatedAt: new Date('2026-03-10T12:00:00Z') };

test('busca el saliente de origen schedule al mismo número, desde el reclamo', () => {
  const w = interruptedMessageWhere(base);
  assert.equal(w.source, 'schedule');
  assert.equal(w.direction, 'out');
  assert.equal(w.body, 'Hola');
  assert.equal(w.timestamp.gte.toISOString(), '2026-03-10T11:58:00.000Z');
  assert.deepEqual(w.chat.OR, [
    { waChatId: '5491112345678' },
    { phone: '5491112345678' },
    { waChatId: '5491112345678@c.us' },
  ]);
});

test('con variables no compara el texto (se renderiza al enviar); grupos por waChatId', () => {
  const w = interruptedMessageWhere({ ...base, to: '123@g.us', body: 'Hola {{nombre}}' });
  assert.equal(w.body, undefined);
  assert.deepEqual(w.chat.OR, [{ waChatId: '123@g.us' }]);
});
