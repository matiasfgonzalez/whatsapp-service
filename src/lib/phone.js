/**
 * Normaliza un número de teléfono: quita +, espacios, guiones y paréntesis.
 * Devuelve null si el resultado no parece un número internacional válido.
 *
 * @param {string} raw
 * @returns {string|null}
 */
export function normalizePhone(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replaceAll(/[\s+\-().]/g, '');
  return /^\d{8,15}$/.test(cleaned) ? cleaned : null;
}

/**
 * Indica si el destino ya es un chat id de WhatsApp (e.g. "123@c.us", "123@lid", "x@g.us").
 */
export function isWaChatId(value) {
  return typeof value === 'string' && /^[\w.-]+@(c\.us|lid|g\.us)$/.test(value);
}

/**
 * Reemplaza variables {{nombre}}, {{telefono}}, {{fecha}}, {{hora}} en un texto.
 *
 * @param {string} text
 * @param {{ name?: string|null, phone?: string|null }} ctx
 */
export function renderTemplate(text, ctx = {}) {
  const now = new Date();
  const vars = {
    nombre: ctx.name || '',
    name: ctx.name || '',
    telefono: ctx.phone || '',
    phone: ctx.phone || '',
    fecha: now.toLocaleDateString('es-AR'),
    hora: now.toLocaleTimeString('es-AR', { hour: '2-digit', minute: '2-digit' }),
  };
  return text.replaceAll(/\{\{\s*(\w+)\s*\}\}/g, (match, key) =>
    key.toLowerCase() in vars ? vars[key.toLowerCase()] : match,
  );
}
