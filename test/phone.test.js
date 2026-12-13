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

test('renderTemplate usa la zona horaria del negocio, no la del servidor', () => {
  // 02:30 UTC del 15/12 = 23:30 del 14/12 en Buenos Aires
  const out = renderTemplate('{{fecha}} {{hora}}', {
    now: new Date('2026-12-15T02:30:00Z'),
    timeZone: 'America/Argentina/Buenos_Aires',
  });
  assert.equal(out, '14/12/2026 23:30');
});

test('hasTemplateVars', async () => {
  const { hasTemplateVars } = await import('../src/lib/phone.js');
  assert.equal(hasTemplateVars('Hola {{ nombre }}'), true);
  assert.equal(hasTemplateVars('Hola {nombre}'), false);
  assert.equal(hasTemplateVars(undefined), false);
});
