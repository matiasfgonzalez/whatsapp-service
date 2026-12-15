import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isAvatarStale,
  isAllowedAvatarUrl,
  avatarVersion,
  downloadAvatar,
  saveAvatarFile,
  removeAvatarFile,
  AvatarQueue,
} from '../src/services/avatarStore.js';

const HOUR = 60 * 60 * 1000;

test('isAvatarStale: nunca consultado, vencido o vigente', () => {
  const now = 1_000 * HOUR;
  assert.equal(isAvatarStale({ avatarCheckedAt: null }, { now, hours: 168 }), true);
  assert.equal(isAvatarStale({ avatarCheckedAt: new Date(now - 200 * HOUR) }, { now, hours: 168 }), true);
  assert.equal(isAvatarStale({ avatarCheckedAt: new Date(now - 2 * HOUR) }, { now, hours: 168 }), false);
  assert.equal(isAvatarStale({ avatarCheckedAt: null }, { now, hours: 0 }), false, '0 lo apaga');
});

test('isAllowedAvatarUrl solo acepta el CDN de WhatsApp por HTTPS', () => {
  assert.equal(isAllowedAvatarUrl('https://pps.whatsapp.net/v/t61/abc.jpg?oe=1'), true);
  assert.equal(isAllowedAvatarUrl('http://pps.whatsapp.net/a.jpg'), false);
  assert.equal(isAllowedAvatarUrl('https://evilwhatsapp.net/a.jpg'), false);
  assert.equal(isAllowedAvatarUrl('https://pps.whatsapp.net.evil.com/a.jpg'), false);
  assert.equal(isAllowedAvatarUrl('https://169.254.169.254/latest'), false);
  assert.equal(isAllowedAvatarUrl('no es url'), false);
});

test('avatarVersion solo existe si hay archivo', () => {
  const at = new Date('2026-12-14T10:00:00Z');
  assert.equal(avatarVersion({ avatarFile: 'avatars/x.jpg', avatarCheckedAt: at }), at.getTime());
  assert.equal(avatarVersion({ avatarFile: null, avatarCheckedAt: at }), null);
});

const fakeFetch = (body, type, status = 200) => async () =>
  new Response(body, { status, headers: { 'content-type': type } });

test('downloadAvatar valida tipo, tamaño y origen', async () => {
  const url = 'https://pps.whatsapp.net/a.jpg';
  const ok = await downloadAvatar(url, { fetchImpl: fakeFetch(new Uint8Array([1, 2, 3]), 'image/jpeg') });
  assert.equal(ok.ext, 'jpg');
  assert.equal(ok.buffer.length, 3);
  await assert.rejects(downloadAvatar(url, { fetchImpl: fakeFetch('<svg/>', 'image/svg+xml') }), /no admitido/);
  await assert.rejects(downloadAvatar(url, { fetchImpl: fakeFetch('x', 'image/jpeg', 404) }), /HTTP 404/);
  await assert.rejects(
    downloadAvatar(url, { fetchImpl: fakeFetch(new Uint8Array(1024 * 1024 + 1), 'image/png') }),
    /grande/,
  );
  await assert.rejects(downloadAvatar('https://example.com/a.jpg', { fetchImpl: fakeFetch('x', 'image/jpeg') }), /no permitida/);
});

test('saveAvatarFile guarda, reemplaza y no sale de la carpeta', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'avatars-'));
  try {
    const id = '8f0c5d2e-1111-4222-8333-944455556666';
    const first = await saveAvatarFile(id, { buffer: Buffer.from('a'), ext: 'jpg' }, null, dir);
    assert.equal(first, path.join('avatars', `${id}.jpg`));
    const second = await saveAvatarFile(id, { buffer: Buffer.from('b'), ext: 'png' }, first, dir);
    assert.equal(fs.existsSync(path.join(dir, first)), false, 'borra la anterior');
    assert.equal(fs.readFileSync(path.join(dir, second), 'utf8'), 'b');
    await assert.rejects(saveAvatarFile('../x', { buffer: Buffer.from('c'), ext: 'jpg' }, null, dir), /inválido/);
    await removeAvatarFile('../outside.txt', dir); // ignorado
    await removeAvatarFile(second, dir);
    assert.equal(fs.existsSync(path.join(dir, second)), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('AvatarQueue: de a uno, sin duplicados y con pausa', async () => {
  const seen = [];
  const sleeps = [];
  const q = new AvatarQueue({
    refresh: async (item) => seen.push(item.id),
    sleep: async (ms) => sleeps.push(ms),
    delayMs: 100,
    jitterMs: 1,
  });
  assert.equal(q.enqueue({ id: 'a' }), true);
  assert.equal(q.enqueue({ id: 'a' }), false);
  q.enqueue({ id: 'b' });
  q.enqueue({ id: 'c' });
  await q.running;
  assert.deepEqual(seen, ['a', 'b', 'c']);
  assert.equal(sleeps.length, 2);
  assert.ok(sleeps.every((ms) => ms >= 100));
});

test('AvatarQueue respeta el tope por hora y se vacía si la línea cae', async () => {
  let t = 0;
  const seen = [];
  const q = new AvatarQueue({
    refresh: async (item) => {
      seen.push(item.id);
      if (item.id === 'boom') throw new Error('falla');
    },
    sleep: async () => {},
    maxPerHour: 2,
    now: () => t,
  });
  q.enqueue({ id: 'boom' });
  q.enqueue({ id: 'b' });
  assert.equal(q.enqueue({ id: 'c' }), false, 'cola llena');
  await q.running;
  q.enqueue({ id: 'd' });
  await q.running;
  assert.deepEqual(seen, ['boom', 'b'], 'sin presupuesto en la misma hora');
  t += 61 * 60 * 1000;
  q.enqueue({ id: 'e' });
  await q.running;
  assert.deepEqual(seen, ['boom', 'b', 'e']);

  let active = true;
  const q2 = new AvatarQueue({ refresh: async () => { active = false; }, sleep: async () => {}, isActive: () => active });
  q2.enqueue({ id: 'x' });
  q2.enqueue({ id: 'y' });
  await q2.running;
  assert.equal(q2.size, 0);
});
