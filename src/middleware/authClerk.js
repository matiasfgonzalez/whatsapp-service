import { clerkClient, verifyToken } from '@clerk/express';
import { markTiming } from './slowRequests.js';
import prisma from '../lib/prisma.js';
import { TtlCache } from '../lib/ttlCache.js';
import { clerkIdentityCache } from '../lib/authCache.js';

// Perfil en Clerk (nombre, email, foto): se vuelve a leer cada 5 minutos
const PROFILE_TTL_MS = 5 * 60 * 1000;
const clerkProfileCache = new TtlCache({ ttlMs: PROFILE_TTL_MS, max: 1000 });

const loadClerkProfile = (clerkId) =>
  clerkProfileCache.load(clerkId, async () => {
    const clerkUser = await clerkClient.users.getUser(clerkId);
    return {
      name: `${clerkUser.firstName || ''} ${clerkUser.lastName || ''}`.trim() || 'Sin nombre',
      email: clerkUser.emailAddresses?.[0]?.emailAddress || '',
      imageUrl: clerkUser.imageUrl || null,
    };
  });

const findUser = (clerkId) =>
  prisma.user.findUnique({ where: { clerkId }, include: { apiKey: true } });

/** Primer ingreso: crea el usuario con los datos de Clerk. */
async function createUser(clerkId, req) {
  const profile = await loadClerkProfile(clerkId);
  markTiming(req, 'clerk');
  const user = await prisma.user
    .create({ data: { clerkId, ...profile }, include: { apiKey: true } })
    .catch((err) => {
      // El primer ingreso dispara varias peticiones en paralelo: si otra lo creó antes, se usa ese
      if (err?.code !== 'P2002') throw err;
      return findUser(clerkId);
    });
  if (!user) throw new Error('No se pudo crear ni leer el usuario');
  return user;
}

/**
 * Copia a la base los cambios de perfil hechos en Clerk. Va en segundo plano: la
 * petición no espera a la API de Clerk por un nombre o una foto.
 */
async function syncProfile(user) {
  if (clerkProfileCache.get(user.clerkId)) return; // revisado hace poco
  const profile = await loadClerkProfile(user.clerkId);
  const changed = Object.keys(profile).some((k) => user[k] !== profile[k]);
  if (changed) await prisma.user.update({ where: { id: user.id }, data: profile });
}

async function loadUser(clerkId, req) {
  const user = await findUser(clerkId);
  markTiming(req, 'db');
  if (!user) return createUser(clerkId, req);
  syncProfile(user).catch((err) => console.warn('⚠️  Perfil de Clerk sin sincronizar:', err.message));
  return user;
}

/** Verifica el Bearer token. Devuelve el clerkId, o responde 401 y devuelve null. */
async function verifyBearer(req, res) {
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith('Bearer ')) {
    res.status(401).json({
      error:
        'Token de autenticación requerido. Envía el header "Authorization: Bearer <token>"',
    });
    return null;
  }

  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    res.status(401).json({ error: 'Token de autenticación vacío' });
    return null;
  }

  // Validación local de firma y vencimiento (en cada petición, nunca desde la caché)
  const { sub: clerkId } = await verifyToken(token, { secretKey: process.env.CLERK_SECRET_KEY });
  markTiming(req, 'token');
  if (!clerkId) {
    res.status(401).json({ error: 'Token inválido' });
    return null;
  }
  return clerkId;
}

function sendAuthError(res, err) {
  // Errores de verificación del token (vencido, firma inválida, mal formado) → 401
  if (
    err?.reason ||
    err?.name === 'TokenVerificationError' ||
    /expired|jwt|token/i.test(err?.message || '')
  ) {
    return res.status(401).json({ error: 'Token expirado o inválido' });
  }
  console.error('❌ Error en autenticación Clerk:', err);
  res.status(500).json({ error: 'Error interno de autenticación' });
}

/**
 * Autentica con Clerk y deja en `req.dbUser` el registro completo (con apiKey),
 * siempre leído de la base. Para las rutas de usuario y API Keys.
 *
 * El frontend debe enviar el header:
 *   Authorization: Bearer <clerk_session_token>
 */
const authClerk = async (req, res, next) => {
  try {
    const clerkId = await verifyBearer(req, res);
    if (!clerkId) return;
    const user = await loadUser(clerkId, req);
    if (!user.active) return res.status(403).json({ error: 'Usuario desactivado' });
    req.dbUser = user;
    next();
  } catch (err) {
    sendAuthError(res, err);
  }
};

/**
 * Autentica con Clerk y deja en `req.user` solo la identidad, con caché breve
 * (lib/authCache.js). Para el resto de las rutas del panel.
 */
export const authClerkIdentity = async (req, res, next) => {
  try {
    const clerkId = await verifyBearer(req, res);
    if (!clerkId) return;
    const user = await clerkIdentityCache.load(clerkId, async () => {
      const { id, name, email, active } = await loadUser(clerkId, req);
      return { id, clerkId, name, email, active };
    });
    if (!user.active) return res.status(403).json({ error: 'Usuario desactivado' });
    req.user = { ...user };
    next();
  } catch (err) {
    sendAuthError(res, err);
  }
};

export default authClerk;
