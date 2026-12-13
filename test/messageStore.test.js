import { test } from 'node:test';
import assert from 'node:assert/strict';
import { markAutomatedSend, isAutomatedOutgoing } from '../src/services/messageStore.js';

test('el origen explícito manda: solo automation/schedule son automáticos', () => {
  assert.equal(isAutomatedOutgoing('b', ['x@c.us'], 'automation'), true);
  assert.equal(isAutomatedOutgoing('b', ['x@c.us'], 'schedule'), true);
  assert.equal(isAutomatedOutgoing('b', ['x@c.us'], 'dashboard'), false);
  assert.equal(isAutomatedOutgoing('b', ['x@c.us'], 'phone'), false);
});

test('sin origen, un envío automático en curso marca el mensaje como automático', () => {
  assert.equal(isAutomatedOutgoing('b', ['x@c.us'], undefined), false);
  const r1 = markAutomatedSend('b', 'x@c.us');
  const r2 = markAutomatedSend('b', 'x@c.us');
  assert.equal(isAutomatedOutgoing('b', ['otro@lid', 'x@c.us'], undefined), true);
  assert.equal(isAutomatedOutgoing('otra', ['x@c.us'], undefined), false);
  r1();
  r1(); // liberar dos veces no descuenta de más
  assert.equal(isAutomatedOutgoing('b', ['x@c.us'], undefined), true);
  r2();
  assert.equal(isAutomatedOutgoing('b', ['x@c.us'], undefined), false);
});
