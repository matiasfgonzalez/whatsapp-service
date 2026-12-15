/**
 * Registra las peticiones lentas (o cortadas por el cliente) con el desglose de
 * etapas que marcó cada middleware (`markTiming`). No registra datos del usuario:
 * solo método, ruta sin querystring, estado y milisegundos.
 *
 * SLOW_REQUEST_MS: umbral en ms (por defecto 3000; 0 lo desactiva).
 */
const THRESHOLD = Number(process.env.SLOW_REQUEST_MS ?? 3000);

/** Marca el fin de una etapa (p. ej. "token", "db", "clerk") en la petición actual. */
export function markTiming(req, label) {
  if (!req._timing) return;
  const now = performance.now();
  req._timing.marks.push(`${label}=${Math.round(now - req._timing.last)}`);
  req._timing.last = now;
}

/** Texto para el log: "GET /api/v1/chats 200 4120ms [token=3 db=4100]". */
export function describeRequest(req, status, ms) {
  const path = (req.originalUrl || req.url || '').split('?')[0];
  const marks = req._timing?.marks.length ? ` [${req._timing.marks.join(' ')}]` : '';
  return `${req.method} ${path} ${status} ${Math.round(ms)}ms${marks}`;
}

export function slowRequests(req, res, next) {
  if (!THRESHOLD) return next();
  const start = performance.now();
  req._timing = { last: start, marks: [] };
  let finished = false;

  res.on('finish', () => {
    finished = true;
    const ms = performance.now() - start;
    if (ms >= THRESHOLD) console.warn(`🐢 Lenta: ${describeRequest(req, res.statusCode, ms)}`);
  });
  res.on('close', () => {
    if (finished) return;
    // Streams (SSE) se cierran siempre así: no es un problema
    if (res.getHeader('content-type')?.toString().startsWith('text/event-stream')) return;
    const ms = performance.now() - start;
    console.warn(`✂️  Cortada por el cliente: ${describeRequest(req, 'sin respuesta', ms)}`);
  });
  next();
}
