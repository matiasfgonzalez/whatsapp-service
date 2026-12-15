import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TtlCache } from '../src/lib/ttlCache.js';

const deferred = () => {
  let resolve, reject;
  const promise = new Promise((a, b) => ([resolve, reject] = [a, b]));
  return { promise, resolve, reject };
};

test('guarda hasta que vence', async () => {
  let now = 0;
  let loads = 0;
  const c = new TtlCache({ ttlMs: 100, now: () => now });
  const load = () => c.load('k', async () => ++loads);
  assert.equal(await load(), 1);
  now = 99;
  assert.equal(await load(), 1);
  now = 100;
  assert.equal(await load(), 2);
});

test('lecturas simultáneas comparten una sola carga', async () => {
  let loads = 0;
  const d = deferred();
  const c = new TtlCache({ ttlMs: 100 });
  const loader = () => (loads++, d.promise);
  const all = Promise.all([c.load('k', loader), c.load('k', loader), c.load('k', loader)]);
  d.resolve('v');
  assert.deepEqual(await all, ['v', 'v', 'v']);
  assert.equal(loads, 1);
});

test('lo inexistente y los errores no se guardan', async () => {
  const c = new TtlCache({ ttlMs: 100 });
  assert.equal(await c.load('k', async () => null), null);
  await assert.rejects(c.load('k', async () => { throw new Error('db'); }), /db/);
  assert.equal(await c.load('k', async () => 'ok'), 'ok');
});

test('invalidar durante una carga impide guardar el valor viejo (clave revocada)', async () => {
  for (const invalidate of [(c) => c.delete('k'), (c) => c.deleteWhere(() => true), (c) => c.clear()]) {
    const d = deferred();
    const c = new TtlCache({ ttlMs: 1000 });
    const first = c.load('k', () => d.promise);
    invalidate(c);
    d.resolve('viejo');
    assert.equal(await first, 'viejo');
    assert.equal(c.get('k'), undefined);
    assert.equal(await c.load('k', async () => 'nuevo'), 'nuevo');
  }
});

test('una carga vieja que termina tarde no pisa a la nueva', async () => {
  const oldLoad = deferred();
  const c = new TtlCache({ ttlMs: 1000 });
  const first = c.load('k', () => oldLoad.promise);
  c.delete('k');
  await c.load('k', async () => 'nuevo');
  oldLoad.resolve('viejo');
  await first;
  assert.equal(c.get('k'), 'nuevo');
});

test('deleteWhere borra solo lo que coincide y respeta el máximo', () => {
  const c = new TtlCache({ ttlMs: 1000, max: 2 });
  c.set('a', { user: 1 });
  c.set('b', { user: 2 });
  c.deleteWhere((v) => v.user === 1);
  assert.equal(c.get('a'), undefined);
  assert.deepEqual(c.get('b'), { user: 2 });
  c.set('c', { user: 3 });
  c.set('d', { user: 4 });
  assert.equal(c.get('b'), undefined, 'sale la más vieja');
});
