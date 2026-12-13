import { test } from 'node:test';
import assert from 'node:assert/strict';
import { hashApiKey, getKeyHint, encryptApiKey, decryptApiKey } from '../src/lib/apiKeyHash.js';

test('hashApiKey es determinístico y SHA-256 hex', () => {
  assert.equal(hashApiKey('abc'), hashApiKey('abc'));
  assert.match(hashApiKey('abc'), /^[0-9a-f]{64}$/);
  assert.notEqual(hashApiKey('abc'), hashApiKey('abd'));
});

test('getKeyHint muestra solo los últimos 8 caracteres', () => {
  assert.equal(getKeyHint('whsvc_0123456789abcdef'), '...89abcdef');
});

test('encrypt/decrypt roundtrip con IV aleatorio', () => {
  process.env.API_KEY_ENCRYPTION_SECRET = 'test-secret';
  const a = encryptApiKey('whsvc_secret');
  const b = encryptApiKey('whsvc_secret');
  assert.notEqual(a, b);
  assert.equal(decryptApiKey(a), 'whsvc_secret');
});

test('el secreto derivado de CLERK_SECRET_KEY equivale a configurar ese mismo valor', () => {
  delete process.env.API_KEY_ENCRYPTION_SECRET;
  process.env.CLERK_SECRET_KEY = 'sk_test_mismo_valor';
  const enc = encryptApiKey('whsvc_x');
  process.env.API_KEY_ENCRYPTION_SECRET = 'sk_test_mismo_valor';
  assert.equal(decryptApiKey(enc), 'whsvc_x');
});

test('decrypt con otra clave falla (GCM autenticado)', () => {
  process.env.API_KEY_ENCRYPTION_SECRET = 'uno';
  const enc = encryptApiKey('whsvc_x');
  process.env.API_KEY_ENCRYPTION_SECRET = 'dos';
  assert.throws(() => decryptApiKey(enc));
});
