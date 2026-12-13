import { verifyOwnership } from './businessOwnership.js';
import { logAudit, getRequestIp } from './auditLog.js';

// Solo alfanumérico, guiones y guiones bajos, 3-50 caracteres
export const BUSINESS_ID_REGEX = /^[a-zA-Z0-9_-]{3,50}$/;

export const validateBusinessId = (businessId) =>
  typeof businessId === 'string' && BUSINESS_ID_REGEX.test(businessId.trim());

/**
 * Verifica propiedad de un businessId existente.
 * Retorna el business si es válido, o responde con error HTTP y retorna null.
 */
export async function requireOwnership(businessId, userId, res) {
  const ownership = await verifyOwnership(businessId, userId);

  if (ownership === null) {
    res.status(404).json({
      error: `No tenés una sesión registrada con businessId "${businessId}".`,
      code: 'BUSINESS_NOT_FOUND',
    });
    return null;
  }
  if (ownership.forbidden) {
    res.status(403).json({
      error: 'No tenés permiso para operar esta sesión.',
      code: 'FORBIDDEN',
    });
    return null;
  }
  if (ownership.inactive) {
    res.status(403).json({ error: 'Esta sesión está desactivada.', code: 'INACTIVE' });
    return null;
  }
  return ownership;
}

// Códigos de error del manager → HTTP status
const ERROR_STATUS = {
  SESSION_NOT_FOUND: 404,
  SESSION_NOT_CONNECTED: 409,
  NO_CONNECTED_SESSIONS: 409,
  INVALID_NUMBER: 400,
  NOT_ON_WHATSAPP: 422,
  SYNC_FAILED: 502,
  MEDIA_UNAVAILABLE: 410,
  MEDIA_TOO_LARGE: 413,
  SESSION_LIMIT: 503,
};

/**
 * Responde un error del manager con status y código consistentes.
 */
export function sendManagerError(res, err) {
  const status = ERROR_STATUS[err.code] || 500;
  if (status === 500) console.error('❌', err);
  res.status(status).json({ error: err.message, code: err.code || 'INTERNAL' });
}

/**
 * Mensaje en castellano para los errores genéricos de zod (los propios de cada
 * esquema ya vienen escritos). Campo faltante o de tipo incorrecto.
 */
export function issueMessage(issue) {
  const field = issue.path.at(-1);
  const name = typeof field === 'string' ? `"${field}"` : 'Un campo';
  if (issue.code === 'invalid_type') {
    if (issue.received === 'undefined' || issue.received === 'null') {
      return `Campo ${name} es obligatorio`.replace('Campo Un campo', 'Falta un campo');
    }
    return `${typeof field === 'string' ? `Campo ${name}` : 'Un campo'}: tipo inválido (se esperaba ${issue.expected})`;
  }
  if (issue.code === 'invalid_date') return `${typeof field === 'string' ? `Campo ${name}` : 'Fecha'}: fecha inválida`;
  return issue.message;
}

/**
 * Responde 400 con el detalle de un error de validación de zod.
 */
export function sendValidationError(res, zodError) {
  const fields = {};
  for (const issue of zodError.issues) {
    const key = issue.path.join('.') || '_';
    fields[key] ??= issueMessage(issue);
  }
  res.status(400).json({
    error: Object.values(fields)[0] || 'Datos inválidos',
    code: 'VALIDATION',
    fields,
  });
}

/**
 * Origen de una acción: dashboard (Clerk JWT) o api (API Key).
 */
export const requestSource = (req) => (req.apiKeyId ? 'api' : 'dashboard');

export const audit = (req, action, resource = null, metadata = undefined) =>
  logAudit({
    userId: req.user.id,
    action,
    resource,
    ip: getRequestIp(req),
    userAgent: req.headers['user-agent'],
    metadata: { source: requestSource(req), ...metadata },
  });
