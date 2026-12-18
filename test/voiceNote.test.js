import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  isOggOpus,
  oggOpusSeconds,
  opusPacketSamples,
  parseWebmOpus,
  toVoiceNote,
  writeOggOpus,
  VOICE_MIME,
} from '../src/lib/voiceNote.js';

// Grabado con MediaRecorder de Chrome (tono de 440 Hz, Opus en WebM)
const webm = fs.readFileSync(new URL('./fixtures/tono-1s.webm', import.meta.url));

/** CRC de Ogg bit a bit (independiente de la tabla del módulo). */
function crc(buf) {
  let c = 0;
  for (const b of buf) {
    c ^= b << 24;
    for (let i = 0; i < 8; i++) c = c & 0x80000000 ? ((c << 1) ^ 0x04c11db7) >>> 0 : (c << 1) >>> 0;
  }
  return c >>> 0;
}

function pages(ogg) {
  const out = [];
  for (let pos = 0; pos < ogg.length; ) {
    assert.equal(ogg.toString('latin1', pos, pos + 4), 'OggS');
    const segs = ogg[pos + 26];
    let len = 27 + segs;
    for (let i = 0; i < segs; i++) len += ogg[pos + 27 + i];
    const page = Buffer.from(ogg.subarray(pos, pos + len));
    const stored = page.readUInt32LE(22);
    page.writeUInt32LE(0, 22);
    out.push({ flags: page[5], granule: Number(page.readBigInt64LE(6)), seq: page.readUInt32LE(18), crcOk: crc(page) === stored });
    pos += len;
  }
  return out;
}

test('el CRC de referencia de Ogg coincide', () => {
  assert.equal(crc(Buffer.from('123456789')).toString(16), '89a1897f');
});

test('parseWebmOpus saca la cabecera y los paquetes de una grabación de Chrome', () => {
  const track = parseWebmOpus(webm);
  assert.equal(track.head.toString('latin1', 0, 8), 'OpusHead');
  assert.ok(track.packets.length > 10);
  const ms = track.packets.reduce((n, p) => n + opusPacketSamples(p), 0) / 48;
  assert.ok(ms > 800 && ms < 1200, `duración ${ms} ms`);
});

test('toVoiceNote arma un Ogg Opus válido: CRC, orden, inicio y fin', () => {
  const note = toVoiceNote({ buffer: webm, mimetype: 'audio/webm;codecs=opus', filename: 'x.webm' });
  assert.equal(note.mimetype, VOICE_MIME);
  assert.equal(note.filename, 'nota-de-voz.ogg');
  assert.ok(isOggOpus(note.buffer));
  const list = pages(note.buffer);
  assert.ok(list.every((p) => p.crcOk), 'CRC');
  assert.deepEqual(list.map((p) => p.seq), list.map((_, i) => i));
  assert.equal(list[0].flags, 0x02);
  assert.equal(list.at(-1).flags, 0x04);
  assert.equal(list[1].granule, 0);
  for (let i = 3; i < list.length; i++) assert.ok(list[i].granule > list[i - 1].granule);
  assert.ok(note.seconds > 0.8 && note.seconds < 1.2, `duración ${note.seconds}`);
});

test('toVoiceNote deja pasar un Ogg Opus (Firefox) sin tocarlo', () => {
  const ogg = toVoiceNote({ buffer: webm, mimetype: 'audio/webm' }).buffer;
  const again = toVoiceNote({ buffer: ogg, mimetype: 'audio/ogg;codecs=opus' });
  assert.equal(again.buffer, ogg);
});

test('una grabación cortada se convierte con lo que llegó entero', () => {
  const cut = webm.subarray(0, Math.floor(webm.length * 0.6));
  const note = toVoiceNote({ buffer: cut, mimetype: 'audio/webm' });
  assert.ok(note.seconds > 0.3 && note.seconds < 0.9, `duración ${note.seconds}`);
  assert.ok(pages(note.buffer).every((p) => p.crcOk));
});

test('otros formatos se rechazan con VOICE_FORMAT', () => {
  for (const file of [
    { buffer: Buffer.from('ID3\x03 no es opus'), mimetype: 'audio/mpeg' },
    { buffer: Buffer.alloc(2), mimetype: 'audio/mp4' },
    { buffer: webm.subarray(0, 40), mimetype: 'audio/webm' },
  ]) {
    assert.throws(() => toVoiceNote(file), (err) => err.code === 'VOICE_FORMAT');
  }
});

test('sin cabecera en el WebM se arma una OpusHead', () => {
  const track = { ...parseWebmOpus(webm), head: null, channels: 1, delayNs: 6_500_000 };
  const ogg = writeOggOpus(track);
  assert.ok(isOggOpus(ogg));
  const segs = ogg[26];
  assert.equal(ogg[27 + segs + 9], 1); // canales
  assert.equal(ogg.readUInt16LE(27 + segs + 10), 312); // pre-skip: 6,5 ms a 48 kHz
  assert.ok(oggOpusSeconds(ogg) > 0.8);
});

test('opusPacketSamples sigue la tabla del byte TOC', () => {
  const pkt = (config, code, count = 0) => Buffer.from([(config << 3) | code, count]);
  assert.equal(opusPacketSamples(pkt(1, 0)), 960); // SILK 20 ms
  assert.equal(opusPacketSamples(pkt(3, 0)), 2880); // SILK 60 ms
  assert.equal(opusPacketSamples(pkt(13, 1)), 1920); // híbrido 20 ms × 2
  assert.equal(opusPacketSamples(pkt(16, 0)), 120); // CELT 2,5 ms
  assert.equal(opusPacketSamples(pkt(31, 3, 3)), 2880); // CELT 20 ms × 3
});
