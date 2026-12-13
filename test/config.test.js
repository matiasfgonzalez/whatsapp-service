import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getConfigWarnings } from '../src/lib/config.js';

const base = {
  NODE_ENV: 'production',
  CLERK_SECRET_KEY: 'sk',
  DATABASE_URL: 'postgres://x',
  API_KEY_ENCRYPTION_SECRET: 's',
  ALLOWED_ORIGINS: 'https://app.example.com',
};

test('configuración completa no genera avisos', () => {
  assert.deepEqual(getConfigWarnings(base), []);
});

test('avisa si falta API_KEY_ENCRYPTION_SECRET o CORS abierto en producción', () => {
  const w = getConfigWarnings({ ...base, API_KEY_ENCRYPTION_SECRET: '', ALLOWED_ORIGINS: '*' });
  assert.equal(w.length, 2);
  assert.match(w[0], /API_KEY_ENCRYPTION_SECRET/);
  assert.match(w[1], /ALLOWED_ORIGINS/);
});

test('en desarrollo no exige secretos de producción', () => {
  assert.deepEqual(getConfigWarnings({ ...base, NODE_ENV: 'development', API_KEY_ENCRYPTION_SECRET: '', ALLOWED_ORIGINS: '' }), []);
});
