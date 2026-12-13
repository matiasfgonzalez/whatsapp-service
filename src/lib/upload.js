import multer from 'multer';
import { safeFilename, UPLOAD_MAX_BYTES } from '../services/mediaStore.js';

// Archivos en memoria (se guardan en MEDIA_DIR después de enviarlos)
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: UPLOAD_MAX_BYTES, files: 1, fields: 6, fieldSize: 8 * 1024 },
});

/**
 * Middleware: carga un único archivo (campo "file") y traduce los errores de
 * multer a respuestas claras.
 */
export function receiveFile(req, res, next) {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') {
      return res.status(413).json({
        error: `El archivo supera ${Math.round(UPLOAD_MAX_BYTES / 1024 / 1024)} MB`,
        code: 'MEDIA_TOO_LARGE',
      });
    }
    return res.status(400).json({ error: 'No se pudo leer el archivo', code: 'VALIDATION' });
  });
}

/**
 * Archivo recibido → { buffer, mimetype, filename } para whatsappManager.sendMedia.
 * null si no vino archivo.
 */
export function uploadedFile(req) {
  if (!req.file?.buffer?.length) return null;
  // multer entrega el nombre en latin1: se recupera el UTF-8 original (acentos, ñ)
  const originalName = Buffer.from(req.file.originalname || '', 'latin1').toString('utf8');
  return {
    buffer: req.file.buffer,
    mimetype: req.file.mimetype || 'application/octet-stream',
    filename: safeFilename(originalName),
  };
}
