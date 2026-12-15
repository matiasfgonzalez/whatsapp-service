import prisma from '../lib/prisma.js';
import { hashApiKey } from '../lib/apiKeyHash.js';
import { apiKeyCache } from '../lib/authCache.js';
import { markTiming } from './slowRequests.js';

// El último uso se muestra en Ajustes: con un minuto de precisión alcanza
const LAST_USED_EVERY_MS = 60_000;
const lastUsedAt = new Map(); // apiKey.id → timestamp de la última escritura

function touchLastUsed(id, now = Date.now()) {
  if (now - (lastUsedAt.get(id) ?? 0) < LAST_USED_EVERY_MS) return;
  lastUsedAt.set(id, now);
  // updateMany: si la clave se borró mientras tanto no es un error
  prisma.apiKey
    .updateMany({ where: { id }, data: { lastUsed: new Date(now) } })
    .catch((err) => console.error('Error actualizando lastUsed:', err.message));
}

/**
 * Middleware que valida la API Key enviada en el header `x-api-key`.
 * Compara el hash SHA-256 de la key recibida contra el hash almacenado en DB
 * (con caché breve, ver lib/authCache.js).
 * Si la key es válida y activa, adjunta el usuario al request (req.user).
 */
const authApiKey = async (req, res, next) => {
  const apiKey = req.headers['x-api-key'];

  if (!apiKey) {
    return res.status(401).json({
      error: 'API Key requerida. Envía el header "x-api-key"',
    });
  }

  try {
    const keyHash = hashApiKey(apiKey);

    const keyRecord = await apiKeyCache.load(keyHash, () =>
      prisma.apiKey.findUnique({
        where: { keyHash },
        select: {
          id: true,
          active: true,
          expiresAt: true,
          user: { select: { id: true, clerkId: true, name: true, email: true, active: true } },
        },
      }),
    );
    markTiming(req, 'db');

    if (!keyRecord) {
      return res.status(401).json({ error: 'API Key inválida' });
    }

    if (!keyRecord.active) {
      return res.status(403).json({ error: 'API Key desactivada' });
    }

    if (keyRecord.expiresAt && new Date() > keyRecord.expiresAt) {
      return res.status(403).json({ error: 'API Key expirada' });
    }

    if (!keyRecord.user.active) {
      return res.status(403).json({ error: 'Usuario desactivado' });
    }

    touchLastUsed(keyRecord.id);

    // Copia: el registro se comparte entre peticiones
    req.user = { ...keyRecord.user };
    req.apiKeyId = keyRecord.id;
    next();
  } catch (err) {
    console.error('❌ Error en autenticación por API Key:', err);
    res.status(500).json({ error: 'Error interno de autenticación' });
  }
};

export default authApiKey;
