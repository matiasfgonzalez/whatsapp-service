import crypto from 'node:crypto';
import net from 'node:net';
import dns from 'node:dns';

/**
 * Firma y validaciones de webhooks salientes.
 *
 * Firma (estilo Stripe): cabecera
 *   X-Centralita-Signature: t=<unix segundos>,v1=<hex HMAC-SHA256(secret, `${t}.${body}`)>
 * El receptor recalcula el HMAC sobre el cuerpo crudo y rechaza timestamps viejos
 * (p.ej. > 5 minutos) para evitar reenvíos.
 */

export const SIGNATURE_HEADER = 'X-Centralita-Signature';

export function generateWebhookSecret() {
  return `whsec_${crypto.randomBytes(24).toString('hex')}`;
}

export function signPayload(secret, body, timestamp = Math.floor(Date.now() / 1000)) {
  const v1 = crypto.createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');
  return `t=${timestamp},v1=${v1}`;
}

/**
 * Verifica una firma (para tests y para documentar cómo hacerlo del lado receptor).
 */
export function verifySignature(secret, body, header, { toleranceSec = 300, now = Date.now() } = {}) {
  const parts = Object.fromEntries(
    String(header || '')
      .split(',')
      .map((kv) => kv.split('=').map((x) => x.trim())),
  );
  const t = Number(parts.t);
  if (!Number.isFinite(t) || !parts.v1) return false;
  if (Math.abs(now / 1000 - t) > toleranceSec) return false;
  const expected = signPayload(secret, body, t).split('v1=')[1];
  const a = Buffer.from(expected, 'hex');
  const b = Buffer.from(parts.v1, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

// ─── SSRF: no permitir que un webhook apunte a la red interna ─────────

const blocked = new net.BlockList();
for (const [addr, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10], // CGNAT
  ['127.0.0.0', 8],
  ['169.254.0.0', 16], // link-local / metadata de clouds
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 3], // multicast + reservadas
]) {
  blocked.addSubnet(addr, prefix, 'ipv4');
}
for (const [addr, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['fc00::', 7], // ULA
  ['fe80::', 10], // link-local
  ['ff00::', 8], // multicast
]) {
  blocked.addSubnet(addr, prefix, 'ipv6');
}

/** ¿La IP es privada, local o reservada? */
export function isPrivateAddress(ip) {
  const family = net.isIP(ip);
  if (!family) return true;
  if (family === 6) {
    // IPv4 mapeada (::ffff:10.0.0.1) → evaluar la IPv4
    const mapped = ip.toLowerCase().match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return blocked.check(mapped[1], 'ipv4');
    return blocked.check(ip, 'ipv6');
  }
  return blocked.check(ip, 'ipv4');
}

export const allowPrivateTargets = () => process.env.WEBHOOK_ALLOW_PRIVATE === 'true';

/**
 * `lookup` para http.request: resuelve el DNS y rechaza IPs internas en el
 * mismo momento de conectar (cubre DNS rebinding: no hay segunda resolución).
 */
export function safeLookup(hostname, options, callback) {
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    const list = Array.isArray(addresses) ? addresses : [{ address: addresses, family: options?.family }];
    if (!allowPrivateTargets()) {
      const bad = list.find((a) => isPrivateAddress(a.address));
      if (bad) {
        const e = new Error(`La URL apunta a una dirección interna (${bad.address})`);
        e.code = 'WEBHOOK_PRIVATE_ADDRESS';
        return callback(e);
      }
    }
    if (options?.all) return callback(null, list);
    return callback(null, list[0].address, list[0].family);
  });
}

/**
 * Valida la URL al guardar. Devuelve un mensaje de error o null.
 * La verificación de IP definitiva se hace al conectar (safeLookup).
 */
export function validateWebhookUrl(raw, { production = process.env.NODE_ENV === 'production' } = {}) {
  let url;
  try {
    url = new URL(raw);
  } catch {
    return 'URL inválida';
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return 'La URL debe empezar con https://';
  if (production && url.protocol !== 'https:') return 'La URL debe usar https://';
  if (url.username || url.password) return 'La URL no puede incluir usuario y contraseña';
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (!allowPrivateTargets()) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) {
      return 'La URL no puede apuntar a la red local';
    }
    if (net.isIP(host) && isPrivateAddress(host)) return 'La URL no puede apuntar a una dirección interna';
  }
  return null;
}
