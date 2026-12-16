import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKeyedQueue } from '../src/lib/keyedQueue.js';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test('misma clave: de a una y en orden', async () => {
  const q = createKeyedQueue();
  const log = [];
  await Promise.all([10, 1, 5].map((ms, i) => q.run('a', async () => {
    log.push(`in${i}`);
    await wait(ms);
    log.push(`out${i}`);
  })));
  assert.deepEqual(log, ['in0', 'out0', 'in1', 'out1', 'in2', 'out2']);
});

test('claves distintas no se esperan', async () => {
  const q = createKeyedQueue();
  const log = [];
  await Promise.all([
    q.run('lenta', async () => { await wait(20); log.push('lenta'); }),
    q.run('rápida', async () => log.push('rápida')),
  ]);
  assert.deepEqual(log, ['rápida', 'lenta']);
});

test('un error llega a quien lo pidió y no frena la cola', async () => {
  const q = createKeyedQueue();
  const bad = q.run('a', async () => { throw new Error('falla'); });
  const good = q.run('a', async () => 'ok');
  await assert.rejects(bad, /falla/);
  assert.equal(await good, 'ok');
  await wait(0);
  assert.equal(q.size, 0, 'no acumula claves');
});
