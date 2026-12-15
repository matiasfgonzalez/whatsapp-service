import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isUpgrade,
  statusesBelow,
  maxStatus,
  rememberAck,
  takeEarlyAck,
  reconcileAcks,
} from '../src/services/ackSync.js';

test('isUpgrade solo avanza entre estados conocidos', () => {
  assert.equal(isUpgrade('pending', 'sent'), true);
  assert.equal(isUpgrade('sent', 'read'), true);
  assert.equal(isUpgrade('read', 'delivered'), false);
  assert.equal(isUpgrade('read', 'read'), false);
  assert.equal(isUpgrade('failed', 'read'), false);
  assert.equal(isUpgrade('received', 'read'), false);
});

test('statusesBelow lista los estados que pueden avanzar', () => {
  assert.deepEqual(statusesBelow('read'), ['pending', 'sent', 'delivered']);
  assert.deepEqual(statusesBelow('sent'), ['pending']);
  assert.deepEqual(statusesBelow('pending'), []);
});

test('maxStatus se queda con el más avanzado', () => {
  assert.equal(maxStatus('pending', 'read'), 'read');
  assert.equal(maxStatus('read', 'sent'), 'read');
  assert.equal(maxStatus('sent', null), 'sent');
});

test('un ack temprano se aplica una sola vez y nunca retrocede', () => {
  rememberAck('linea', 'wa-1', 'delivered', 1000);
  rememberAck('linea', 'wa-1', 'sent', 1100); // llegó desordenado
  assert.equal(takeEarlyAck('linea', 'wa-1', 1200), 'delivered');
  assert.equal(takeEarlyAck('linea', 'wa-1', 1300), null);
  assert.equal(takeEarlyAck('otra', 'wa-1', 1300), null);
});

test('un ack temprano vencido se descarta', () => {
  rememberAck('linea', 'wa-2', 'read', 0);
  assert.equal(takeEarlyAck('linea', 'wa-2', 5 * 60 * 1000), null);
});

test('reconcileAcks aplica solo avances y tolera errores', async () => {
  const items = [
    { id: 'a', waMessageId: 'wa-a', status: 'pending' },
    { id: 'b', waMessageId: 'wa-b', status: 'delivered' },
    { id: 'c', waMessageId: 'wa-c', status: 'sent' },
    { id: 'd', waMessageId: 'wa-d', status: 'sent' },
  ];
  const real = { 'wa-a': 'read', 'wa-b': 'sent', 'wa-c': null };
  const applied = [];
  const r = await reconcileAcks(items, {
    fetchStatus: async (id) => {
      if (id === 'wa-d') throw new Error('sin sesión');
      return real[id];
    },
    apply: async (item, status) => applied.push([item.id, status]),
  });
  assert.deepEqual(r, { total: 4, updated: 1 });
  assert.deepEqual(applied, [['a', 'read']]);
});

test('reconcileAcks se corta si la línea deja de estar activa', async () => {
  let checks = 0;
  const r = await reconcileAcks([{ waMessageId: 'x', status: 'sent' }, { waMessageId: 'y', status: 'sent' }], {
    fetchStatus: async () => {
      checks++;
      return 'read';
    },
    apply: async () => {},
    isActive: () => checks === 0,
  });
  assert.equal(checks, 1);
  assert.equal(r.updated, 1);
});
