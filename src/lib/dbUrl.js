/**
 * Opciones del pool de conexiones del servicio a partir de DATABASE_URL.
 *
 * @returns {{ pool: import('pg').PoolConfig, schema?: string }}
 */
export function databasePool(env = process.env) {
  const pool = {
    max: 10,
    connectionTimeoutMillis: 10_000,
    // Abrir una conexión cuesta varios viajes de ida y vuelta (TCP, TLS, login). El valor
    // por defecto de pg (10 s) haría pagar eso en el primer pedido después de cada pausa.
    idleTimeoutMillis: 5 * 60_000,
    keepAlive: true,
  };
  let url;
  try {
    url = new URL(env.DATABASE_URL);
  } catch {
    // URL rara o ausente: que el error lo dé la conexión
    return { pool: { ...pool, connectionString: env.DATABASE_URL } };
  }

  // Parámetros propios de Prisma que el driver no conoce
  const params = url.searchParams;
  const limit = Number(params.get('connection_limit'));
  if (Number.isInteger(limit) && limit > 0) pool.max = limit;
  const schema = params.get('schema') || undefined;
  for (const p of ['connection_limit', 'pool_timeout', 'pgbouncer', 'schema']) params.delete(p);

  // pg ya trata estos modos como verify-full (valida el certificado), pero avisa que
  // va a cambiar: se pide explícitamente para no perder la validación al actualizar.
  if (['prefer', 'require', 'verify-ca'].includes(params.get('sslmode')) && !params.has('uselibpqcompat')) {
    params.set('sslmode', 'verify-full');
  }
  return { pool: { ...pool, connectionString: url.toString() }, ...(schema && { schema }) };
}

/**
 * URL de conexión directa a Postgres para migraciones (ver scripts/migrate.js).
 */
export function directDatabaseUrl(env = process.env) {
  if (env.DIRECT_URL) return env.DIRECT_URL;
  const url = env.DATABASE_URL;
  if (!url) return url;
  try {
    const parsed = new URL(url);
    if (parsed.hostname.includes('-pooler.')) {
      parsed.hostname = parsed.hostname.replace('-pooler.', '.');
      // Parámetros propios de pgbouncer: no aplican a la conexión directa
      parsed.searchParams.delete('pgbouncer');
      return parsed.toString();
    }
  } catch {
    // URL rara: usarla tal cual
  }
  return url;
}
