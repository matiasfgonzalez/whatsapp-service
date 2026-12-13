import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { sweepOldMedia, absoluteMediaPath, MEDIA_DIR } from '../src/services/mediaStore.js';

const DAY = 24 * 60 * 60 * 1000;

test('sweepOldMedia borra solo archivos más viejos que el límite', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'media-'));
  const sub = path.join(dir, 'business-1');
  fs.mkdirSync(sub);
  const old = path.join(sub, 'old.jpg');
  const recent = path.join(sub, 'new.jpg');
  fs.writeFileSync(old, 'x'.repeat(10));
  fs.writeFileSync(recent, 'y'.repeat(20));
  const now = Date.now();
  fs.utimesSync(old, new Date(now - 40 * DAY), new Date(now - 40 * DAY));

  const res = await sweepOldMedia({ days: 30, dir, now });
  assert.deepEqual(res, { deleted: 1, freedBytes: 10, keptBytes: 20 });
  assert.equal(fs.existsSync(old), false);
  assert.equal(fs.existsSync(recent), true);
  fs.rmSync(dir, { recursive: true, force: true });
});

test('sweepOldMedia con 0 días no toca nada y tolera carpeta inexistente', async () => {
  assert.deepEqual(await sweepOldMedia({ days: 0, dir: '/no/existe' }), {
    deleted: 0,
    freedBytes: 0,
    keptBytes: 0,
  });
  assert.deepEqual(await sweepOldMedia({ days: 5, dir: path.join(os.tmpdir(), 'nope-xyz-123') }), {
    deleted: 0,
    freedBytes: 0,
    keptBytes: 0,
  });
});

test('absoluteMediaPath bloquea rutas fuera de MEDIA_DIR', () => {
  assert.ok(absoluteMediaPath('b/1.jpg').startsWith(MEDIA_DIR));
  assert.throws(() => absoluteMediaPath('../../etc/passwd'));
  assert.throws(() => absoluteMediaPath(''));
});

test('safeFilename quita rutas y caracteres peligrosos', async () => {
  const { safeFilename } = await import('../src/services/mediaStore.js');
  assert.equal(safeFilename('../../etc/passwd'), 'passwd');
  assert.equal(safeFilename('C:\\Users\\x\\foto ñ.jpg'), 'foto ñ.jpg');
  assert.equal(safeFilename('a<b>:c|d?.pdf'), 'abcd.pdf');
  assert.equal(safeFilename(''), 'archivo');
  assert.equal(safeFilename('..'), 'archivo');
  const long = safeFilename(`${'x'.repeat(300)}.docx`);
  assert.equal(long.length, 120);
  assert.ok(long.endsWith('.docx'));
});

test('sendModeFor: foto/video/audio nativos, el resto como documento', async () => {
  const { sendModeFor } = await import('../src/services/mediaStore.js');
  assert.deepEqual(sendModeFor('image/jpeg'), { asDocument: false, kind: 'image' });
  assert.deepEqual(sendModeFor('video/mp4'), { asDocument: false, kind: 'video' });
  assert.deepEqual(sendModeFor('audio/ogg; codecs=opus'), { asDocument: false, kind: 'audio' });
  assert.deepEqual(sendModeFor('application/pdf'), { asDocument: true, kind: 'document' });
  assert.deepEqual(sendModeFor('image/svg+xml'), { asDocument: true, kind: 'document' });
  assert.deepEqual(sendModeFor(''), { asDocument: true, kind: 'document' });
});
