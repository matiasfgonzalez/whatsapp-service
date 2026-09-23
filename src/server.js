// Cargar .env ANTES que cualquier otro módulo (algunos leen process.env al importarse)
import 'dotenv/config';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import whatsappRoutes from './routes/whatsappRoutes.js';
import userRoutes from './routes/userRoutes.js';
import apiKeyRoutes from './routes/apiKeyRoutes.js';
import whatsappManager from './whatsapp/whatsappManager.js';
import prisma from './lib/prisma.js';
import authClerk from './middleware/authClerk.js';
import authApiKey from './middleware/authApiKey.js';
import authApiKeyOrClerk from './middleware/authApiKeyOrClerk.js';
import chatRoutes from './routes/chatRoutes.js';
import messageRoutes from './routes/messageRoutes.js';
import templateRoutes from './routes/templateRoutes.js';
import automationRoutes from './routes/automationRoutes.js';
import scheduleRoutes from './routes/scheduleRoutes.js';
import statsRoutes from './routes/statsRoutes.js';
import auditRoutes from './routes/auditRoutes.js';
import eventRoutes from './routes/eventRoutes.js';
import { startAutomationEngine } from './services/automationEngine.js';
import { startScheduler, stopScheduler } from './services/scheduler.js';

const app = express();

// Detrás de un proxy (el dashboard, Render, nginx) la IP real viene en X-Forwarded-For.
// Por defecto se confía en 1 salto; configurable con TRUST_PROXY (número, lista o "false").
const trustProxy = process.env.TRUST_PROXY ?? '1';
app.set(
  'trust proxy',
  trustProxy === 'false' ? false : /^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy,
);

// ─── Seguridad ───────────────────────────────────────────
app.use(helmet());

// CORS — restringir orígenes en producción
const allowedOrigins = process.env.ALLOWED_ORIGINS
  ? process.env.ALLOWED_ORIGINS.split(',')
  : ['*'];

app.use(
  cors({
    origin: allowedOrigins.includes('*') ? true : allowedOrigins,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'],
    allowedHeaders: ['Content-Type', 'Authorization', 'x-api-key'],
  }),
);

// Rate limiting global
app.use(
  rateLimit({
    windowMs: 15 * 60 * 1000, // 15 minutos
    max: process.env.NODE_ENV === 'production' ? 1000 : 10000,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: 'Demasiadas solicitudes, intenta más tarde' },
  }),
);

// ─── Body parsing ────────────────────────────────────────
app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: true, limit: '1mb' }));

// ─── Health check ────────────────────────────────────────
app.get('/health', (_req, res) => {
  // `api` permite al dashboard detectar si el backend está desactualizado
  res.json({ status: 'ok', api: 2, uptime: process.uptime() });
});

// ─── Rutas ───────────────────────────────────────────────

// Rutas protegidas por Clerk (usuario logueado desde el frontend)
app.use('/api/v1/users', authClerk, userRoutes);
app.use('/api/v1/api-keys', authClerk, apiKeyRoutes);

// Rutas protegidas por API Key O Clerk JWT (dashboard + integraciones externas)
app.use('/api/v1/whatsapp', authApiKeyOrClerk, whatsappRoutes);
app.use('/api/v1/chats', authApiKeyOrClerk, chatRoutes);
app.use('/api/v1/messages', authApiKeyOrClerk, messageRoutes);
app.use('/api/v1/templates', authApiKeyOrClerk, templateRoutes);
app.use('/api/v1/automations', authApiKeyOrClerk, automationRoutes);
app.use('/api/v1/scheduled', authApiKeyOrClerk, scheduleRoutes);
app.use('/api/v1/stats', authApiKeyOrClerk, statsRoutes);
app.use('/api/v1/audit-logs', authApiKeyOrClerk, auditRoutes);
app.use('/api/v1/events', authApiKeyOrClerk, eventRoutes);

// Mantener ruta legacy por compatibilidad (solo API Key)
app.use('/whatsapp', authApiKey, whatsappRoutes);

// ─── 404 ─────────────────────────────────────────────────
app.use((_req, res) => {
  res.status(404).json({ error: 'Ruta no encontrada' });
});

// ─── Manejo global de errores ────────────────────────────
app.use((err, _req, res, _next) => {
  console.error('❌ Error no controlado:', err);
  res.status(err.status || 500).json({
    error:
      process.env.NODE_ENV === 'production'
        ? 'Error interno del servidor'
        : err.message,
  });
});

// ─── Iniciar servidor ────────────────────────────────────
const PORT = process.env.PORT || 3001;

const server = app.listen(PORT, () => {
  console.log(`🚀 WhatsApp Service running on port ${PORT}`);
  console.log(`📋 Health check: http://localhost:${PORT}/health`);

  startAutomationEngine();
  startScheduler();
  // Reabrir sesiones con autenticación guardada (no bloquea el arranque)
  whatsappManager
    .restoreSessions()
    .catch((err) => console.error('❌ Error restaurando sesiones:', err.message));
});

// ─── Graceful shutdown ───────────────────────────────────
const shutdown = async (signal) => {
  console.log(`\n🛑 ${signal} recibido. Cerrando sesiones...`);
  stopScheduler();
  await whatsappManager.destroyAll();
  await prisma.$disconnect();
  server.close(() => {
    console.log('👋 Servidor cerrado correctamente');
    process.exit(0);
  });
  // Cerrar conexiones abiertas (SSE) para que close() no quede esperando
  server.closeAllConnections();
};

process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
