import express from 'express';
import prisma from '../lib/prisma.js';

const router = express.Router();

/**
 * GET /audit-logs?page=1&limit=20&action=message.send&resource=mi-negocio
 * Actividad del usuario autenticado.
 */
router.get('/', async (req, res) => {
  const page = Math.max(parseInt(req.query.page, 10) || 1, 1);
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
  const { action, resource } = req.query;

  const where = {
    userId: req.user.id,
    ...(typeof action === 'string' && action && { action: { startsWith: action } }),
    ...(typeof resource === 'string' && resource && { resource }),
  };

  const [data, total] = await Promise.all([
    prisma.auditLog.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
      select: {
        id: true,
        action: true,
        resource: true,
        metadata: true,
        ip: true,
        createdAt: true,
      },
    }),
    prisma.auditLog.count({ where }),
  ]);

  res.json({ data, total, page, pageSize: limit, totalPages: Math.ceil(total / limit) });
});

export default router;
