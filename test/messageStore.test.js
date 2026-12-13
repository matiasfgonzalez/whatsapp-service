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

test('describeQuote: sin cita devuelve vacío', async () => {
  const { describeQuote } = await import('../src/services/messageStore.js');
  assert.deepEqual(await describeQuote({ _data: {} }, null), {});
});

test('describeQuote: texto, adjunto con caption y autor por número', async () => {
  const { describeQuote } = await import('../src/services/messageStore.js');
  const text = await describeQuote(
    {
      _data: {
        quotedStanzaID: 'ABC123',
        quotedMsg: { type: 'chat', body: 'Hola, ¿precio?' },
        quotedParticipant: '5491112345678@c.us',
      },
    },
    null,
  );
  assert.deepEqual(text, {
    quotedKey: 'ABC123',
    quotedType: 'chat',
    quotedBody: 'Hola, ¿precio?',
    quotedAuthor: '5491112345678',
    quotedFromMe: null,
  });

  // La miniatura base64 de una foto nunca se usa como texto
  const photo = await describeQuote(
    { _data: { quotedStanzaID: 'X', quotedMsg: { type: 'image', body: '/9j/4AAQ...', caption: 'Mirá esto' } } },
    null,
  );
  assert.equal(photo.quotedBody, 'Foto: Mirá esto');
  const bare = await describeQuote({ _data: { quotedStanzaID: 'Y', quotedMsg: { type: 'ptt' } } }, null);
  assert.equal(bare.quotedBody, 'Nota de voz');
});

test('el bot se pausa cuando responde una persona (no automático, reciente)', async () => {
  const { shouldPauseForHuman } = await import('../src/services/messageStore.js');
  const now = Date.parse('2026-03-10T12:00:00Z');
  const recent = new Date(now - 10_000);
  assert.equal(shouldPauseForHuman({ takeoverMinutes: 60, automated: false, timestamp: recent, now }), true);
  assert.equal(shouldPauseForHuman({ takeoverMinutes: 60, automated: true, timestamp: recent, now }), false);
  assert.equal(shouldPauseForHuman({ takeoverMinutes: 0, automated: false, timestamp: recent, now }), false);
  // Historial importado (viejo): no pausa
  assert.equal(shouldPauseForHuman({ takeoverMinutes: 60, automated: false, timestamp: new Date(now - 3600_000), now }), false);
});
