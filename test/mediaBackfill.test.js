import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backfillMedia } from '../src/services/mediaBackfill.js';

const items = [{ id: 'a', waMessageId: 'wa-a' }, { id: 'b', waMessageId: 'wa-b' }, { id: 'c', waMessageId: 'wa-c' }, { id: 'd', waMessageId: 'wa-d' }];

test('backfillMedia cuenta recuperados, vencidos y errores', async () => {
  const downloaded = [];
  const r = await backfillMedia(items, {
    delayMs: 0,
    fetchWaMessage: async (id) => (id === 'wa-b' ? null : { id }),
    download: async (m) => {
      if (m.id === 'c') throw Object.assign(new Error('vencido'), { code: 'MEDIA_UNAVAILABLE' });
      if (m.id === 'd') throw new Error('falla de red');
      downloaded.push(m.id);
    },
  });
  assert.deepEqual(r, { total: 4, ok: 1, gone: 2, failed: 1 });
  assert.deepEqual(downloaded, ['a']);
});

test('backfillMedia se corta si la línea deja de estar activa', async () => {
  let calls = 0;
  const r = await backfillMedia(items, {
    delayMs: 0,
    isActive: () => calls < 2,
    fetchWaMessage: async (id) => ({ id }),
    download: async () => { calls++; },
  });
  assert.equal(r.ok, 2);
});
