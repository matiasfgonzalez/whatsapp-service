import express from 'express';
import bus from '../lib/events.js';
import { getUserBusinessIds } from '../lib/businessOwnership.js';

const router = express.Router();

const HEARTBEAT_MS = 25_000;

/**
 * GET /events — Server-Sent Events con la actividad en vivo del usuario:
 * mensajes nuevos, cambios de estado de sesión (incluye aviso de QR), ACKs, etc.
 *
 * Solo se envían eventos de sesiones que pertenecen al usuario.
 */
router.get('/', async (req, res) => {
  res.set({
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no', // desactiva buffering en nginx / proxies
  });
  res.flushHeaders();

  const userId = req.user.id;
  // Conjunto de sesiones del usuario; se refresca si aparece una nueva
  let owned = new Set(await getUserBusinessIds(userId));

  const send = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  const onEvent = async (evt) => {
    // Los eventos llevan userId cuando se pudo resolver; si no, se usa el set local
    const evtUser = evt.data?.userId;
    if (evtUser && evtUser !== userId) return;
    if (!evtUser && !owned.has(evt.businessId)) {
      owned = new Set(await getUserBusinessIds(userId));
      if (!owned.has(evt.businessId)) return;
    }
    const { userId: _omit, ...data } = evt.data || {};
    send(evt.type, { businessId: evt.businessId, ...data, at: evt.at });
  };

  bus.on('event', onEvent);
  send('ready', { at: Date.now() });

  const heartbeat = setInterval(() => res.write(': ping\n\n'), HEARTBEAT_MS);

  req.on('close', () => {
    clearInterval(heartbeat);
    bus.off('event', onEvent);
  });
});

export default router;
