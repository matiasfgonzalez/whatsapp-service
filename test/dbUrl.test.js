import { test } from 'node:test';
import assert from 'node:assert/strict';
import { directDatabaseUrl } from '../src/lib/dbUrl.js';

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
