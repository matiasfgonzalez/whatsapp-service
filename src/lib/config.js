/**
 * Chequeos de configuración al arrancar. No cortan el servicio (un corte por
 * configuración en producción sería peor), pero se loguean y se cuentan en /health.
 */
export function getConfigWarnings(env = process.env) {
  const warnings = [];
  const production = env.NODE_ENV === 'production';

  if (production && !env.API_KEY_ENCRYPTION_SECRET) {
    warnings.push(
      'API_KEY_ENCRYPTION_SECRET no está configurado: las API Keys se cifran con una clave derivada de CLERK_SECRET_KEY y rotar Clerk impediría mostrarlas. Para no perder las existentes, configurá API_KEY_ENCRYPTION_SECRET con el mismo valor actual de CLERK_SECRET_KEY.',
    );
  }
  if (production && (!env.ALLOWED_ORIGINS || env.ALLOWED_ORIGINS.split(',').includes('*'))) {
    warnings.push('ALLOWED_ORIGINS no restringe orígenes (CORS abierto a cualquier sitio).');
  }
  if (!env.CLERK_SECRET_KEY) {
    warnings.push('CLERK_SECRET_KEY no está configurado: el dashboard no podrá autenticarse.');
  }
  if (!env.DATABASE_URL) {
    warnings.push('DATABASE_URL no está configurado.');
  }
  return warnings;
}
