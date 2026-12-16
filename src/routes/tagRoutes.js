import express from 'express';
import { z } from '../lib/validation.js';
import prisma from '../lib/prisma.js';
import { sendValidationError, audit } from '../lib/routeHelpers.js';

const router = express.Router();

// Colores de la paleta del panel (el backend solo valida el nombre)
export const TAG_COLORS = ['green', 'blue', 'amber', 'red', 'purple', 'pink', 'teal', 'gray'];
export const MAX_TAGS_PER_USER = 50;

// Sin valores por defecto: también valida cambios parciales, que no deben tocar el resto
const tagFields = z.object({
  name: z
    .string()
    .trim()
    .min(1, 'El nombre es obligatorio')
    .max(30, 'Máximo 30 caracteres'),
  color: z.enum(TAG_COLORS, 'Color inválido'),
});
const tagSchema = tagFields.extend({ color: tagFields.shape.color.default('green') });

const withCount = { _count: { select: { chats: true } } };

const serialize = (tag) => ({
  id: tag.id,
  name: tag.name,
  color: tag.color,
  createdAt: tag.createdAt,
  chats: tag._count?.chats ?? 0,
});

/**
 * GET /tags — Etiquetas del usuario con cantidad de conversaciones
 */
router.get('/', async (req, res) => {
  const tags = await prisma.tag.findMany({
    where: { userId: req.user.id },
    orderBy: { name: 'asc' },
    include: withCount,
  });
  res.json(tags.map(serialize));
});

/**
 * POST /tags — Crear etiqueta { name, color? }
 */
router.post('/', async (req, res) => {
  const parsed = tagSchema.safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  const count = await prisma.tag.count({ where: { userId: req.user.id } });
  if (count >= MAX_TAGS_PER_USER) {
    return res
      .status(409)
      .json({ error: `Podés tener hasta ${MAX_TAGS_PER_USER} etiquetas`, code: 'TAG_LIMIT' });
  }

  if (await nameTaken(req.user.id, parsed.data.name)) return duplicateError(res);

  try {
    const tag = await prisma.tag.create({ data: { ...parsed.data, userId: req.user.id } });
    await audit(req, 'tag.create', null, { tagId: tag.id, name: tag.name });
    res.status(201).json(serialize(tag));
  } catch (err) {
    if (err.code === 'P2002') return duplicateError(res);
    throw err;
  }
});

const duplicateError = (res) =>
  res.status(409).json({ error: 'Ya existe una etiqueta con ese nombre', code: 'TAG_EXISTS' });

/** "Ventas" y "ventas" se consideran la misma etiqueta */
const nameTaken = (userId, name, exceptId) =>
  prisma.tag.findFirst({
    where: {
      userId,
      name: { equals: name, mode: 'insensitive' },
      ...(exceptId && { id: { not: exceptId } }),
    },
    select: { id: true },
  });

async function loadOwnedTag(req, res) {
  const tag = await prisma.tag.findFirst({ where: { id: req.params.id, userId: req.user.id } });
  if (!tag) res.status(404).json({ error: 'Etiqueta no encontrada', code: 'TAG_NOT_FOUND' });
  return tag;
}

/**
 * PATCH /tags/:id — Renombrar / cambiar color
 */
router.patch('/:id', async (req, res) => {
  const tag = await loadOwnedTag(req, res);
  if (!tag) return;
  const parsed = tagFields
    .partial()
    .refine((d) => Object.keys(d).length > 0, 'No hay cambios para guardar')
    .safeParse(req.body || {});
  if (!parsed.success) return sendValidationError(res, parsed.error);

  if (parsed.data.name && (await nameTaken(req.user.id, parsed.data.name, tag.id))) {
    return duplicateError(res);
  }

  try {
    const updated = await prisma.tag.update({
      where: { id: tag.id },
      data: parsed.data,
      include: withCount,
    });
    res.json(serialize(updated));
  } catch (err) {
    if (err.code === 'P2002') return duplicateError(res);
    throw err;
  }
});

/**
 * DELETE /tags/:id — Borra la etiqueta (se quita de todas las conversaciones)
 */
router.delete('/:id', async (req, res) => {
  const tag = await loadOwnedTag(req, res);
  if (!tag) return;
  await prisma.tag.delete({ where: { id: tag.id } });
  await audit(req, 'tag.delete', null, { tagId: tag.id, name: tag.name });
  res.json({ message: 'Etiqueta eliminada' });
});

export default router;
