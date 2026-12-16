import express from 'express';
import { z } from '../lib/validation.js';
import prisma from '../lib/prisma.js';
import { sendValidationError } from '../lib/routeHelpers.js';

const router = express.Router();

const templateSchema = z.object({
  name: z.string().trim().min(1, 'El nombre es obligatorio').max(100),
  body: z
    .string()
    .trim()
    .min(1, 'El contenido es obligatorio')
    .max(4096, 'El contenido no puede superar 4096 caracteres'),
});

/** GET /templates */
router.get('/', async (req, res) => {
  const templates = await prisma.template.findMany({
    where: { userId: req.user.id },
    orderBy: { updatedAt: 'desc' },
  });
  res.json(templates);
});

/** POST /templates */
router.post('/', async (req, res) => {
  const parsed = templateSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const template = await prisma.template.create({
    data: { ...parsed.data, userId: req.user.id },
  });
  res.status(201).json(template);
});

/** PUT /templates/:id */
router.put('/:id', async (req, res) => {
  const parsed = templateSchema.partial().safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const result = await prisma.template.updateMany({
    where: { id: req.params.id, userId: req.user.id },
    data: parsed.data,
  });
  if (result.count === 0) {
    return res.status(404).json({ error: 'Plantilla no encontrada' });
  }
  res.json(await prisma.template.findUnique({ where: { id: req.params.id } }));
});

/** DELETE /templates/:id */
router.delete('/:id', async (req, res) => {
  const result = await prisma.template.deleteMany({
    where: { id: req.params.id, userId: req.user.id },
  });
  if (result.count === 0) {
    return res.status(404).json({ error: 'Plantilla no encontrada' });
  }
  res.json({ message: 'Plantilla eliminada' });
});

export default router;
