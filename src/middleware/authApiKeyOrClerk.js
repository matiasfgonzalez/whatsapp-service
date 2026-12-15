import authApiKey from './authApiKey.js';
import { authClerkIdentity } from './authClerk.js';

/**
 * Middleware de autenticación dual para rutas de WhatsApp.
 *
 * Acepta DOS métodos de autenticación:
 *   1. API Key (header `x-api-key`) — para integraciones externas/programáticas
 *   2. Clerk JWT (header `Authorization: Bearer <token>`) — para el dashboard
 *
 * Los dos dejan `req.user` con { id, clerkId, name, email, active }.
 */
const authApiKeyOrClerk = (req, res, next) => {
  if (req.headers['x-api-key']) return authApiKey(req, res, next);
  if (req.headers.authorization?.startsWith('Bearer ')) return authClerkIdentity(req, res, next);

  return res.status(401).json({
    error:
      'Autenticación requerida. Envía el header "x-api-key" o "Authorization: Bearer <token>"',
  });
};

export default authApiKeyOrClerk;
