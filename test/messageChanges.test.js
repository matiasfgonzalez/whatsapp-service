import test from 'node:test';
import assert from 'node:assert/strict';
import { previewOf, publicMessage, REVOKED_PREVIEW } from '../src/services/messageStore.js';
import { editTime } from '../src/services/messageChanges.js';

test('publicMessage oculta el contenido de un mensaje eliminado para todos', () => {
  const m = {
    id: 'm1',
    body: 'mi CBU es 123',
    type: 'image',
    hasMedia: true,
    mediaFile: 'a/b.jpg',
    mediaMime: 'image/jpeg',
    quotedBody: 'citado',
    reactions: [{ emoji: '👍' }],
    timestamp: new Date(0),
    revokedAt: new Date(1),
  };
  const shown = publicMessage(m);
  assert.equal(shown.body, '');
  assert.equal(shown.hasMedia, false);
  assert.equal(shown.mediaFile, null);
  assert.equal(shown.quotedBody, null);
  assert.deepEqual(shown.reactions, []);
  assert.equal(shown.id, 'm1');
  assert.equal(shown.type, 'image');
  assert.ok(!JSON.stringify(shown).includes('CBU'));
  // Sin eliminar, igual que antes
  const normal = { ...m, revokedAt: null };
  assert.equal(publicMessage(normal), normal);
});

test('previewOf de un eliminado y hora de edición', () => {
  assert.equal(previewOf('', 'revoked'), REVOKED_PREVIEW);
  assert.equal(previewOf('hola', 'chat'), 'hola');
  assert.equal(editTime(1797433753000).getTime(), 1797433753000);
  const before = Date.now();
  assert.ok(editTime(undefined).getTime() >= before);
  assert.ok(editTime(12).getTime() >= before);
});
