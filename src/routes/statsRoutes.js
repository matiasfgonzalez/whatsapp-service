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

  const businesses = await prisma.business.findMany({
    where: {
      userId: req.user.id,
      active: true,
      ...(typeof businessId === 'string' && businessId && { businessId }),
    },
    select: { id: true, businessId: true },
  });
  const ids = businesses.map((b) => b.id);

  const tz = process.env.DEFAULT_TIMEZONE || 'America/Argentina/Buenos_Aires';
  // Fecha local YYYY-MM-DD en la zona horaria del negocio
  const localDay = (d) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(d);

  const series = [];
  for (let i = DAYS - 1; i >= 0; i--) {
    series.push({ date: localDay(new Date(Date.now() - i * 86_400_000)), in: 0, out: 0, automated: 0 });
  }
  // Margen de un día extra para cubrir diferencias de zona horaria
  const since = new Date(Date.now() - (DAYS + 1) * 86_400_000);
  const byBusiness = { businessId: { in: ids } };

  const [unreadChats, activeRules, pendingScheduled, daily] = await Promise.all([
    prisma.chat.count({ where: { ...byBusiness, unreadCount: { gt: 0 }, archived: false } }),
    prisma.autoReplyRule.count({ where: { ...byBusiness, active: true } }),
    prisma.scheduledMessage.count({ where: { ...byBusiness, status: 'pending' } }),
    ids.length
      ? prisma.$queryRaw`
          SELECT to_char(("timestamp" AT TIME ZONE 'UTC') AT TIME ZONE ${tz}, 'YYYY-MM-DD') AS day,
                 direction,
                 COUNT(*)::int AS count,
                 (COUNT(*) FILTER (WHERE source = 'automation'))::int AS automated
          FROM messages
          WHERE business_id = ANY(${ids}) AND "timestamp" >= ${since}
          GROUP BY 1, 2`
      : [],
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
