import test from 'node:test';
import assert from 'node:assert/strict';
import { extractLinks, sharedWhere, toSharedItem } from '../src/services/sharedFiles.js';

test('extractLinks: http, https y www, sin puntuación final ni repetidos', () => {
  assert.deepEqual(extractLinks('Mirá https://tienda.com/p?id=3, y www.ejemplo.com.ar. Repito https://tienda.com/p?id=3!'), [
    'https://tienda.com/p?id=3',
    'https://www.ejemplo.com.ar',
  ]);
  assert.deepEqual(extractLinks('(ver http://a.io/x)'), ['http://a.io/x']);
  assert.deepEqual(extractLinks('sin enlaces, sólo texto'), []);
  assert.deepEqual(extractLinks(null), []);
  assert.equal(extractLinks('https://a.io https://b.io https://c.io', 2).length, 2);
});

test('sharedWhere: cada tipo excluye lo eliminado para todos', () => {
  for (const k of ['media', 'docs', 'links', 'starred']) assert.equal(sharedWhere(k).revokedAt, null);
  assert.deepEqual(sharedWhere('media').type, { in: ['image', 'video'] });
  assert.equal(sharedWhere('docs').type, 'document');
  assert.deepEqual(sharedWhere('starred').starredAt, { not: null });
  assert.equal(sharedWhere('otro'), null);
});

test('toSharedItem no expone la ruta del archivo', () => {
  const item = toSharedItem({ id: 'm', chatId: 'c', type: 'image', mediaFile: 'b/x.jpg', body: 'hola https://x.io', timestamp: 't' }, 'links');
  assert.equal(item.cached, true);
  assert.equal('mediaFile' in item, false);
  assert.deepEqual(item.links, ['https://x.io']);
  assert.equal('links' in toSharedItem({ id: 'm', body: '' }, 'media'), false);
});

test('toSharedItem: los destacados dicen cuándo y quién escribió (en grupos)', () => {
  const at = new Date('2026-12-19T10:00:00Z');
  const item = toSharedItem({ id: 'm', body: 'Dirección: Rivadavia 120', starredAt: at, authorName: 'Ana' }, 'starred');
  assert.equal(item.starredAt, at);
  assert.equal(item.authorName, 'Ana');
  assert.equal(item.caption, 'Dirección: Rivadavia 120');
  assert.equal('starredAt' in toSharedItem({ id: 'm', body: '' }, 'docs'), false);
});
