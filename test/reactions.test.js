import test from 'node:test';
import assert from 'node:assert/strict';
import { diffReactions, ME, normalizeReaction, publicReaction } from '../src/services/reactions.js';

const PARENT = 'false_5491145102200@c.us_3EB0A1B2C3D4E5F6';

test('normalizeReaction: evento en vivo de un contacto (hora en segundos)', () => {
  const r = normalizeReaction({
    id: { fromMe: false, remote: '5491145102200@c.us', id: 'AAA', _serialized: 'false_5491145102200@c.us_AAA' },
    msgId: { _serialized: PARENT },
    senderId: '5491145102200@c.us',
    reaction: '👍',
    timestamp: 1797433753.5,
  });
  assert.deepEqual(r, {
    parentId: PARENT,
    sender: '5491145102200@c.us',
    fromMe: false,
    emoji: '👍',
    timestamp: new Date(1797433753500),
  });
});

test('normalizeReaction: nuestra desde el teléfono, quitada, y forma de getReactions (ms)', () => {
  const mine = normalizeReaction({
    msgKey: 'true_5491145102200@c.us_BBB',
    parentMsgKey: PARENT,
    senderUserJid: '111@lid',
    reactionText: '',
    timestamp: 1797459073790,
  });
  assert.equal(mine.sender, ME);
  assert.equal(mine.fromMe, true);
  assert.equal(mine.emoji, '');
  assert.equal(mine.timestamp.getTime(), 1797459073790);
});

test('normalizeReaction descarta lo que no se puede ubicar', () => {
  assert.equal(normalizeReaction(null), null);
  assert.equal(normalizeReaction({ reaction: '👍', senderId: 'x@c.us' }), null);
  assert.equal(normalizeReaction({ msgId: PARENT, id: 'false_x_y', reaction: '👍' }), null);
});

test('diffReactions: agrega, cambia, quita y deja igual lo que no cambió', () => {
  const t = new Date();
  const stored = [
    { sender: 'a@c.us', emoji: '👍' },
    { sender: 'b@c.us', emoji: '❤️' },
    { sender: ME, emoji: '😂' },
  ];
  const current = [
    { sender: 'a@c.us', emoji: '👍', timestamp: t },
    { sender: 'b@c.us', emoji: '😮', timestamp: t },
    { sender: 'c@c.us', emoji: '🙏', timestamp: t },
    { sender: 'd@c.us', emoji: '', timestamp: t },
  ];
  const { upsert, remove } = diffReactions(stored, current);
  assert.deepEqual(upsert.map((r) => [r.sender, r.emoji]), [['b@c.us', '😮'], ['c@c.us', '🙏']]);
  assert.deepEqual(remove, [ME]);
  assert.deepEqual(diffReactions(stored, []).remove, ['a@c.us', 'b@c.us', ME]);
  assert.deepEqual(diffReactions([], []), { upsert: [], remove: [] });
});

test('publicReaction muestra el número pero no ids internos', () => {
  const t = new Date();
  assert.deepEqual(publicReaction({ emoji: '👍', sender: '5491145102200@c.us', senderName: 'Camila', timestamp: t }), {
    emoji: '👍', fromMe: false, senderName: 'Camila', senderPhone: '5491145102200', timestamp: t,
  });
  assert.equal(publicReaction({ emoji: '👍', sender: '123@lid', timestamp: t }).senderPhone, null);
  assert.equal(publicReaction({ emoji: '👍', sender: ME, timestamp: t }).fromMe, true);
});
