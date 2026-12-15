import express from 'express';
import prisma from '../lib/prisma.js';
import whatsappManager from '../whatsapp/whatsappManager.js';

const router = express.Router();

const DAYS = 14;

/**
 * GET /stats — Resumen para el panel principal.
 * Query: businessId? (filtra por una sesión)
 */
router.get('/', async (req, res) => {
  const { businessId } = req.query;

  const only = typeof businessId === 'string' && businessId ? businessId : null;
  const business = { userId: req.user.id, active: true, ...(only && { businessId: only }) };

  const tz = process.env.DEFAULT_TIMEZONE || 'America/Argentina/Buenos_Aires';
  // Fecha local YYYY-MM-DD en la zona horaria del negocio
  const localDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);

  const series = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    series.push({ date: localDay(new Date(Date.now() - i * 86_400_000)), in: 0, out: 0, automated: 0 });
  }
  // Margen de un día extra para cubrir diferencias de zona horaria
  const since = new Date(Date.now() - (DAYS + 1) * 86_400_000);

  // Todas filtran por dueño en la misma consulta: salen juntas, sin esperar la lista de números
  const [businesses, unreadChats, activeRules, pendingScheduled, daily] = await Promise.all([
    prisma.business.findMany({ where: business, select: { businessId: true } }),
    prisma.chat.count({ where: { business, unreadCount: { gt: 0 }, archived: false } }),
    prisma.autoReplyRule.count({ where: { business, active: true } }),
    prisma.scheduledMessage.count({ where: { business, status: 'pending' } }),
    prisma.$queryRaw`
      SELECT to_char((m."timestamp" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day,
             m.direction,
             COUNT(*)::int AS count,
             (COUNT(*) FILTER (WHERE m.source = 'automation'))::int AS automated
      FROM messages m
      JOIN businesses b ON b.id = m.business_id
      WHERE b.user_id = ${req.user.id} AND b.active
        AND (${only}::text IS NULL OR b.business_id = ${only})
        AND m."timestamp" >= ${since}
      GROUP BY 1, 2`,
  ]);

  for (const row of daily) {
    const point = series.find((p) => p.date === row.day);
    if (!point) continue;
    point[row.direction] = row.count;
    point.automated += row.automated;
  }
  const today = series.at(-1);

  res.json({
    sessions: {
      total: businesses.length,
      connected: businesses.filter((b) => whatsappManager.isConnected(b.businessId)).length,
    },
    today: { received: today.in, sent: today.out, automated: today.automated },
    unreadChats,
    activeRules,
    pendingScheduled,
    daily: series,
  });
});

export default router;
