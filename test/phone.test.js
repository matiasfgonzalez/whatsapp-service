import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePhone, isWaChatId, renderTemplate } from '../src/lib/phone.js';

test('normalizePhone', () => {
  assert.equal(normalizePhone('+54 9 (11) 1234-5678'), '5491112345678');
  assert.equal(normalizePhone('123'), null);
  assert.equal(normalizePhone('abc12345678'), null);
  assert.equal(normalizePhone(5491112345678), null);
});

test('isWaChatId', () => {
  assert.equal(isWaChatId('5491112345678@c.us'), true);
  assert.equal(isWaChatId('12345@lid'), true);
  assert.equal(isWaChatId('1203630@g.us'), true);
  assert.equal(isWaChatId('5491112345678'), false);
  assert.equal(isWaChatId('x@evil.com'), false);
});

test('renderTemplate reemplaza variables conocidas y deja las desconocidas', () => {
  const out = renderTemplate('Hola {{nombre}} ({{ telefono }}) {{otra}}', {
    name: 'Ana',
    phone: '549111',
  });
  assert.equal(out, 'Hola Ana (549111) {{otra}}');
  assert.match(renderTemplate('{{fecha}} {{hora}}'), /^\d{1,2}\/\d{1,2}\/\d{4} \d{2}:\d{2}/);
  assert.equal(renderTemplate('Hola {{NOMBRE}}', {}), 'Hola ');
});
