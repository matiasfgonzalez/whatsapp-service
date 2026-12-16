import { test } from 'node:test';
import assert from 'node:assert/strict';
import { databasePool, directDatabaseUrl } from '../src/lib/dbUrl.js';

test('DIRECT_URL tiene prioridad', () => {
  assert.equal(directDatabaseUrl({ DIRECT_URL: 'postgres://d', DATABASE_URL: 'postgres://p' }), 'postgres://d');
});

test('Neon: quita -pooler del host y el parámetro pgbouncer', () => {
  const url = directDatabaseUrl({
    DATABASE_URL: 'postgresql://u:p@ep-x-123-pooler.sa-east-1.aws.neon.tech/db?sslmode=require&pgbouncer=true',
  });
  assert.equal(url, 'postgresql://u:p@ep-x-123.sa-east-1.aws.neon.tech/db?sslmode=require');
});

test('sin pooler queda igual', () => {
  assert.equal(directDatabaseUrl({ DATABASE_URL: 'postgresql://u:p@localhost:5432/db' }), 'postgresql://u:p@localhost:5432/db');
  assert.equal(directDatabaseUrl({}), undefined);
});

test('pool: valida el certificado y conserva el resto de la URL', () => {
  const { pool, schema } = databasePool({
    DATABASE_URL: 'postgresql://u:p%40ss@ep-x-pooler.sa-east-1.aws.neon.tech/db?sslmode=require&channel_binding=require',
  });
  assert.equal(
    pool.connectionString,
    'postgresql://u:p%40ss@ep-x-pooler.sa-east-1.aws.neon.tech/db?sslmode=verify-full&channel_binding=require',
  );
  assert.equal(schema, undefined);
  assert.equal(pool.max, 10);
  assert.ok(pool.idleTimeoutMillis >= 60_000);
});

test('pool: traduce los parámetros de Prisma', () => {
  const { pool, schema } = databasePool({
    DATABASE_URL: 'postgresql://u:p@localhost:5432/db?schema=app&connection_limit=3&pool_timeout=5&pgbouncer=true',
  });
  assert.equal(pool.connectionString, 'postgresql://u:p@localhost:5432/db');
  assert.equal(pool.max, 3);
  assert.equal(schema, 'app');
});

test('pool: sin TLS pedido no lo fuerza, y sslmode=disable se respeta', () => {
  for (const url of ['postgresql://u:p@localhost:5432/db', 'postgresql://u:p@localhost:5432/db?sslmode=disable']) {
    assert.equal(databasePool({ DATABASE_URL: url }).pool.connectionString, url);
  }
  assert.equal(databasePool({}).pool.connectionString, undefined);
});
