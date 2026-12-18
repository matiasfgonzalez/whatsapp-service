/**
 * Notas de voz. WhatsApp las espera en Ogg con Opus; Chrome y Edge graban Opus pero
 * dentro de WebM. Acá se pasan los paquetes Opus de un contenedor al otro, sin volver a
 * codificar (sin ffmpeg): la calidad no cambia y tarda milisegundos.
 *
 * Referencias: Matroska/WebM (EBML), RFC 7845 (Opus en Ogg), RFC 6716 §3.1 (byte TOC),
 * RFC 3533 (páginas Ogg).
 */

const voiceError = (message) => Object.assign(new Error(message), { code: 'VOICE_FORMAT' });

export const VOICE_MIME = 'audio/ogg; codecs=opus';
const MAX_PACKET = 255 * 255 - 1; // un paquete por página como mucho (Opus no pasa de 1275 bytes por trama)

// ─── WebM ────────────────────────────────────────────────

// Contenedores que se recorren por dentro (suelen venir con tamaño "desconocido")
const MASTERS = new Set([
  0x18538067, // Segment
  0x1654ae6b, // Tracks
  0xae, // TrackEntry
  0xe1, // Audio
  0x1f43b675, // Cluster
  0xa0, // BlockGroup
]);
const ID = {
  ebml: 0x1a45dfa3,
  docType: 0x4282,
  trackNumber: 0xd7,
  codecId: 0x86,
  codecPrivate: 0x63a2,
  codecDelay: 0x56aa,
  channels: 0x9f,
  samplingFrequency: 0xb5,
  simpleBlock: 0xa3,
  block: 0xa1,
};

/** Número de largo variable de EBML. Con `keepMarker` (ids) se conserva el bit de largo. */
function readVint(buf, pos, keepMarker) {
  const first = buf[pos];
  if (first === undefined) return null;
  let len = 1;
  while (len <= 8 && !(first & (0x80 >> (len - 1)))) len++;
  if (len > 8 || pos + len > buf.length) return null;
  let value = keepMarker ? first : first & (0xff >> len);
  let allOnes = value === 0xff >> len;
  for (let i = 1; i < len; i++) {
    value = value * 256 + buf[pos + i];
    if (buf[pos + i] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: !keepMarker && allOnes };
}

const readUint = (buf) => buf.reduce((n, b) => n * 256 + b, 0);

function readFloat(buf) {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  return buf.length === 4 ? view.getFloat32(0) : buf.length === 8 ? view.getFloat64(0) : 0;
}

/**
 * Extrae la pista Opus de un WebM: cabecera (CodecPrivate) y paquetes en orden.
 * @returns {{ head: Buffer|null, packets: Buffer[], channels: number, rate: number, delayNs: number }}
 */
export function parseWebmOpus(buf) {
  const tracks = [];
  const blocks = [];
  let docType = null;
  let pos = 0;
  while (pos < buf.length) {
    const id = readVint(buf, pos, true);
    if (!id) break;
    const size = readVint(buf, pos + id.len, false);
    if (!size) break;
    const start = pos + id.len + size.len;
    if (MASTERS.has(id.value)) {
      if (id.value === 0xae) tracks.push({ number: null, codec: null, head: null, channels: 1, rate: 48000, delayNs: 0 });
      pos = start; // se entra al contenedor: sus hijos vienen a continuación
      continue;
    }
    if (size.unknown) throw voiceError('El audio grabado está dañado.');
    const end = start + size.value;
    if (end > buf.length) break; // grabación cortada: se usa lo que llegó entero
    const data = buf.subarray(start, end);
    const current = tracks.at(-1);
    switch (id.value) {
      case ID.ebml: {
        // Dentro de la cabecera EBML sólo interesa el tipo de documento
        let p = 0;
        while (p < data.length) {
          const cid = readVint(data, p, true);
          const csize = cid && readVint(data, p + cid.len, false);
          if (!cid || !csize) break;
          const cstart = p + cid.len + csize.len;
          if (cid.value === ID.docType) docType = data.subarray(cstart, cstart + csize.value).toString('latin1');
          p = cstart + csize.value;
        }
        break;
      }
      case ID.trackNumber:
        if (current) current.number = readUint(data);
        break;
      case ID.codecId:
        if (current) current.codec = data.toString('latin1');
        break;
      case ID.codecPrivate:
        if (current) current.head = Buffer.from(data);
        break;
      case ID.codecDelay:
        if (current) current.delayNs = readUint(data);
        break;
      case ID.channels:
        if (current) current.channels = readUint(data);
        break;
      case ID.samplingFrequency:
        if (current) current.rate = Math.round(readFloat(data)) || 48000;
        break;
      case ID.simpleBlock:
      case ID.block:
        blocks.push(data);
        break;
      default:
        break; // el resto (Info, Cues, Tags, Void…) se saltea
    }
    pos = end;
  }

  if (docType !== 'webm' && docType !== 'matroska') throw voiceError('El archivo no es un audio WebM.');
  const opus = tracks.find((t) => t.codec === 'A_OPUS');
  if (!opus) throw voiceError('La grabación no está en Opus: grabá desde Chrome, Edge o Firefox.');

  const packets = [];
  for (const block of blocks) {
    const tn = readVint(block, 0, false);
    if (!tn || tn.value !== opus.number) continue;
    const flags = block[tn.len + 2];
    // MediaRecorder no agrupa tramas ("lacing"); si viniera agrupado, no se adivina
    if (flags & 0x06) throw voiceError('Formato de grabación no soportado.');
    const frame = block.subarray(tn.len + 3);
    if (frame.length && frame.length <= MAX_PACKET) packets.push(Buffer.from(frame));
  }
  if (!packets.length) throw voiceError('La grabación está vacía.');
  return { head: opus.head, packets, channels: opus.channels, rate: opus.rate, delayNs: opus.delayNs };
}

// ─── Opus ────────────────────────────────────────────────

/** Muestras (a 48 kHz) que decodifica un paquete, según su byte TOC (RFC 6716 §3.1). */
export function opusPacketSamples(packet) {
  const toc = packet[0];
  const config = toc >> 3;
  const tenths = // duración de cada trama, en décimas de ms
    config < 12 ? [100, 200, 400, 600][config & 3] : config < 16 ? [100, 200][config & 1] : [25, 50, 100, 200][config & 3];
  const code = toc & 3;
  const frames = code === 0 ? 1 : code === 3 ? (packet[1] ?? 0) & 0x3f : 2;
  return (frames * tenths * 48) / 10;
}

function opusHead({ head, channels, rate, delayNs }) {
  if (head?.length >= 19 && head.toString('latin1', 0, 8) === 'OpusHead') return head;
  const out = Buffer.alloc(19);
  out.write('OpusHead', 0, 'latin1');
  out[8] = 1;
  out[9] = Math.min(Math.max(channels, 1), 2);
  out.writeUInt16LE(Math.round((delayNs * 48000) / 1e9) || 312, 10);
  out.writeUInt32LE(rate, 12);
  return out; // ganancia 0 y mapeo 0 (mono/estéreo)
}

function opusTags() {
  const vendor = Buffer.from('Centralita', 'latin1');
  const out = Buffer.alloc(8 + 4 + vendor.length + 4);
  out.write('OpusTags', 0, 'latin1');
  out.writeUInt32LE(vendor.length, 8);
  vendor.copy(out, 12);
  return out; // sin comentarios
}

// ─── Ogg ─────────────────────────────────────────────────

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let r = i << 24;
    for (let j = 0; j < 8; j++) r = r & 0x80000000 ? (r << 1) ^ 0x04c11db7 : r << 1;
    t[i] = r >>> 0;
  }
  return t;
})();

function oggCrc(buf) {
  let crc = 0;
  for (const b of buf) crc = ((crc << 8) ^ CRC_TABLE[((crc >>> 24) ^ b) & 0xff]) >>> 0;
  return crc;
}

function oggPage(packets, { granule, serial, seq, flags }) {
  const lacing = [];
  for (const p of packets) {
    for (let n = p.length; ; n -= 255) {
      lacing.push(Math.min(n, 255));
      if (n < 255) break;
    }
  }
  const header = Buffer.alloc(27 + lacing.length);
  header.write('OggS', 0, 'latin1');
  header[5] = flags;
  header.writeBigInt64LE(BigInt(granule), 6);
  header.writeUInt32LE(serial, 14);
  header.writeUInt32LE(seq, 18);
  header[26] = lacing.length;
  Buffer.from(lacing).copy(header, 27);
  const page = Buffer.concat([header, ...packets]);
  page.writeUInt32LE(oggCrc(page), 22);
  return page;
}

/** Arma un Ogg Opus con la cabecera y los paquetes dados. */
export function writeOggOpus(track, { serial = 0x43_65_6e_74 } = {}) {
  const pages = [
    oggPage([opusHead(track)], { granule: 0, serial, seq: 0, flags: 0x02 }),
    oggPage([opusTags()], { granule: 0, serial, seq: 1, flags: 0 }),
  ];
  let granule = 0;
  let batch = [];
  let segments = 0;
  const flush = (last) => {
    pages.push(oggPage(batch, { granule, serial, seq: pages.length, flags: last ? 0x04 : 0 }));
    batch = [];
    segments = 0;
  };
  track.packets.forEach((packet, i) => {
    const need = Math.floor(packet.length / 255) + 1;
    // Páginas de hasta ~1 s (50 paquetes de 20 ms) y nunca más de 255 segmentos
    if (batch.length && (segments + need > 255 || batch.length >= 50)) flush(false);
    batch.push(packet);
    segments += need;
    granule += opusPacketSamples(packet);
    if (i === track.packets.length - 1) flush(true);
  });
  return Buffer.concat(pages);
}

/** ¿Es un Ogg cuyo primer paquete es una cabecera Opus? */
export function isOggOpus(buf) {
  if (buf.length < 47 || buf.toString('latin1', 0, 4) !== 'OggS') return false;
  const segs = buf[26];
  return buf.toString('latin1', 27 + segs, 35 + segs) === 'OpusHead';
}

/** Duración en segundos de un Ogg Opus (granule de la última página menos pre-skip). */
export function oggOpusSeconds(buf) {
  const last = buf.lastIndexOf('OggS', buf.length, 'latin1');
  if (last < 0 || !isOggOpus(buf)) return 0;
  const granule = Number(buf.readBigInt64LE(last + 6));
  const preSkip = buf.readUInt16LE(27 + buf[26] + 10);
  return Math.max(0, granule - preSkip) / 48000;
}

/**
 * Archivo grabado → nota de voz lista para WhatsApp. Acepta Ogg Opus (Firefox) tal cual
 * y WebM Opus (Chrome, Edge), que se reempaqueta.
 * @param {{ buffer: Buffer, mimetype: string, filename: string }} file
 * @throws {Error} code VOICE_FORMAT si no es un audio Opus
 */
export function toVoiceNote(file) {
  const mime = String(file.mimetype || '').split(';')[0].trim().toLowerCase();
  let buffer;
  if (isOggOpus(file.buffer)) buffer = file.buffer;
  else if (
    mime === 'audio/webm' ||
    mime === 'video/webm' ||
    (file.buffer.length >= 4 && file.buffer.readUInt32BE(0) === ID.ebml)
  ) {
    buffer = writeOggOpus(parseWebmOpus(file.buffer));
  } else {
    throw voiceError('Las notas de voz tienen que ser audio Opus (WebM u Ogg).');
  }
  return { buffer, mimetype: VOICE_MIME, filename: 'nota-de-voz.ogg', seconds: oggOpusSeconds(buffer) };
}
