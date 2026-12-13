#!/usr/bin/env node
/**
 * Ejecuta `prisma migrate <args>` con una conexión DIRECTA a Postgres.
 *
 * Prisma toma un advisory lock de sesión durante las migraciones. A través de
 * un pooler en modo transacción (pgbouncer, Neon "-pooler") el unlock puede ir
 * a otra conexión del servidor y el lock queda tomado: el siguiente arranque
 * falla con "Timed out trying to acquire a postgres advisory lock".
 *
 * URL usada, en orden:
 *   1. DIRECT_URL, si está definida
 *   2. DATABASE_URL sin "-pooler" en el host (convención de Neon)
 *   3. DATABASE_URL tal cual
 *
 * Si igual encuentra un lock colgado (de una ejecución anterior por el pooler),
 * reintenta una vez sin lock: hay una sola instancia que migra.
 *
 * Uso: node scripts/migrate.js deploy | node scripts/migrate.js dev --create-only --name x
 */
import 'dotenv/config';
import { spawnSync } from 'node:child_process';
import { directDatabaseUrl } from '../src/lib/dbUrl.js';

function run(args, extraEnv) {
  const result = spawnSync('npx', ['prisma', 'migrate', ...args], {
    env: { ...process.env, DATABASE_URL: directDatabaseUrl(), ...extraEnv },
    encoding: 'utf8',
    shell: process.platform === 'win32',
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  process.stdout.write(result.stdout || '');
  process.stderr.write(result.stderr || '');
  return result;
}

const args = process.argv.slice(2);
if (!args.length) args.push('deploy');

let result = run(args);
if (result.status !== 0 && `${result.stdout}${result.stderr}`.includes('advisory lock')) {
  console.warn('⚠️  Lock de migración colgado (ejecución previa por el pooler): reintentando sin lock');
  result = run(args, { PRISMA_SCHEMA_DISABLE_ADVISORY_LOCK: '1' });
}
process.exit(result.status ?? 1);
