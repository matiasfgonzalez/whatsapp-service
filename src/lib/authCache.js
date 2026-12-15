import { TtlCache } from './ttlCache.js';

/**
 * Identidad ya verificada, para no consultar la base en cada petición.
 *
 * Solo guarda a quién pertenece la credencial. La firma y el vencimiento del token
 * de Clerk, y el vencimiento de la API Key, se comprueban siempre.
 *
 * Crear, regenerar o desactivar una API Key invalida al usuario al instante. Un
 * cambio hecho por fuera de este proceso (directo en la base) tarda como mucho
 * AUTH_CACHE_SECONDS en aplicarse. 0 desactiva la caché.
 */
const configured = Number(process.env.AUTH_CACHE_SECONDS ?? 30);
const ttlMs = (Number.isFinite(configured) ? Math.max(configured, 0) : 30) * 1000;

/** hash de la API Key → registro con su usuario */
export const apiKeyCache = new TtlCache({ ttlMs });
/** clerkId → usuario normalizado */
export const clerkIdentityCache = new TtlCache({ ttlMs });

/** Olvida todo lo guardado sobre un usuario (users.id). */
export function invalidateIdentity(userId) {
  apiKeyCache.deleteWhere((record) => record.user.id === userId);
  clerkIdentityCache.deleteWhere((user) => user.id === userId);
}
