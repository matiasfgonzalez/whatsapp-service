import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  generateWebhookSecret,
  isPrivateAddress,
  signPayload,
  validateWebhookUrl,
  verifySignature,
} from '../src/lib/webhookSecurity.js';
import { backoffFor, toWebhookEvent, webhookMatches, MAX_ATTEMPTS } from '../src/services/webhooks.js';

test('firma HMAC verificable y con tolerancia de tiempo', () => {
  const secret = generateWebhookSecret();
  assert.match(secret, /^whsec_[0-9a-f]{48}$/);
  const body = JSON.stringify({ hola: 'mundo' });
  const now = Date.now();
  const header = signPayload(secret, body, Math.floor(now / 1000));
  assert.match(header, /^t=\d+,v1=[0-9a-f]{64}$/);
  assert.equal(verifySignature(secret, body, header, { now }), true);
  assert.equal(verifySignature(secret, body + ' ', header, { now }), false);
  assert.equal(verifySignature('otro', body, header, { now }), false);
  assert.equal(verifySignature(secret, body, header, { now: now + 10 * 60_000 }), false);
  assert.equal(verifySignature(secret, body, 'basura', { now }), false);
});

test('IPs internas bloqueadas', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:10.0.0.1', 'nope']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('validación de URL', () => {
  assert.equal(validateWebhookUrl('https://hooks.example.com/x'), null);
  assert.equal(validateWebhookUrl('http://hooks.example.com/x', { production: false }), null);
  assert.match(validateWebhookUrl('http://hooks.example.com/x', { production: true }), /https/);
  assert.match(validateWebhookUrl('ftp://x.com'), /https/);
  assert.match(validateWebhookUrl('no es url'), /inválida/);
  assert.match(validateWebhookUrl('https://localhost:3000/x'), /red local/);
  assert.match(validateWebhookUrl('https://127.0.0.1/x'), /interna/);
  assert.match(validateWebhookUrl('https://[::1]/x'), /interna/);
  assert.match(validateWebhookUrl('https://u:p@example.com/x'), /usuario/);
});

test('eventos internos → eventos públicos', () => {
  const msg = { id: 'm', direction: 'in', body: 'hola', mediaFile: 'secreto/ruta.jpg' };
  const r = toWebhookEvent({ type: 'message.new', data: { message: msg, chat: { id: 'c', waChatId: 'w', name: 'Ana', extra: 1 }, userId: 'u' } });
  assert.equal(r.event, 'message.received');
  assert.equal(r.data.message.mediaFile, undefined); // no se filtran rutas internas
  assert.equal(r.data.chat.extra, undefined);
  assert.equal(toWebhookEvent({ type: 'message.new', data: { message: { direction: 'out' } } }).event, 'message.sent');
  assert.equal(toWebhookEvent({ type: 'chat.updated', data: {} }), null);
  assert.deepEqual(toWebhookEvent({ type: 'session.status', data: { status: 'connected', userId: 'u' } }).data, { status: 'connected', hasQR: false, error: null });
});

test('filtro por evento y línea', () => {
  const hook = { active: true, events: ['message.received'], businessId: null };
  assert.equal(webhookMatches(hook, 'message.received', 'b1'), true);
  assert.equal(webhookMatches(hook, 'message.sent', 'b1'), false);
  assert.equal(webhookMatches({ ...hook, businessId: 'b2' }, 'message.received', 'b1'), false);
  assert.equal(webhookMatches({ ...hook, active: false }, 'message.received', 'b1'), false);
  assert.equal(webhookMatches(hook, 'ping', 'b1'), true);
});

test('espera creciente entre reintentos', () => {
  assert.equal(backoffFor(1), 0);
  assert.equal(backoffFor(2), 30_000);
  assert.ok(backoffFor(MAX_ATTEMPTS) >= 3_600_000);
  assert.equal(backoffFor(99), backoffFor(MAX_ATTEMPTS));
});

test('postJson rechaza IPs internas literales (Node no llama a lookup)', async () => {
  const { postJson } = await import('../src/services/webhooks.js');
  delete process.env.WEBHOOK_ALLOW_PRIVATE;
  await assert.rejects(postJson('http://127.0.0.1:9/x', '{}', {}), { code: 'WEBHOOK_PRIVATE_ADDRESS' });
  await assert.rejects(postJson('http://[::1]:9/x', '{}', {}), { code: 'WEBHOOK_PRIVATE_ADDRESS' });
  // Nombre que resuelve a loopback: lo frena safeLookup al conectar
  await assert.rejects(postJson('http://localhost:9/x', '{}', {}), { code: 'WEBHOOK_PRIVATE_ADDRESS' });
});

test('toWebhookEvent: reacción, edición y eliminación', () => {
  const chat = { id: 'c', waChatId: 'w@c.us', name: 'Ana', phone: '549', isGroup: false, extra: 1 };
  const base = { id: 'm', waMessageId: 'false_w@c.us_X', direction: 'in', type: 'chat', timestamp: 't', body: 'secreto' };
  const reaction = { emoji: '👍', fromMe: false, senderName: 'Ana', senderPhone: '549', timestamp: 't', removed: false };

  let r = toWebhookEvent({ type: 'message.updated', data: { message: { ...base, reactions: [reaction] }, chat, change: { kind: 'reaction', reaction } } });
  assert.equal(r.event, 'message.reaction');
  assert.deepEqual(r.data.reaction, reaction);
  assert.deepEqual(r.data.reactions, [reaction]);
  assert.equal(r.data.message.body, undefined, 'la reacción no repite el contenido');
  assert.equal(r.data.chat.extra, undefined);

  r = toWebhookEvent({ type: 'message.updated', data: { message: { ...base, reactions: [] }, chat, change: { kind: 'reaction', reaction: null } } });
  assert.equal(r.data.reaction, null);

  r = toWebhookEvent({ type: 'message.updated', data: { message: { ...base, body: 'nuevo', editedAt: 'e' }, chat, change: { kind: 'edit' } } });
  assert.equal(r.event, 'message.edited');
  assert.equal(r.data.message.body, 'nuevo');
  assert.equal(r.data.message.editedAt, 'e');

  r = toWebhookEvent({ type: 'message.updated', data: { message: { ...base, revokedAt: 'r' }, chat, change: { kind: 'revoke' } } });
  assert.equal(r.event, 'message.revoked');
  assert.equal(r.data.message.revokedAt, 'r');
  assert.ok(!JSON.stringify(r).includes('secreto'), 'un eliminado no manda el contenido');

  // Otros cambios (cita completada, origen) no generan webhook
  assert.equal(toWebhookEvent({ type: 'message.updated', data: { message: base } }), null);
});

test('destacar un mensaje es interno: no sale por webhooks', () => {
  assert.equal(toWebhookEvent({ type: 'message.updated', data: { message: { id: 'm' }, change: { kind: 'star' } } }), null);
});
