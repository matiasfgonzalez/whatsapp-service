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
