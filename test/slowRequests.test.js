import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeRequest, markTiming } from '../src/middleware/slowRequests.js';

test('describeRequest: método, ruta sin querystring, estado y etapas', () => {
  const req = { method: 'GET', originalUrl: '/api/v1/chats?search=ana', _timing: { last: performance.now(), marks: [] } };
  markTiming(req, 'token');
  const line = describeRequest(req, 200, 4120.4);
  assert.match(line, /^GET \/api\/v1\/chats 200 4120ms \[token=\d+\]$/);
  assert.ok(!line.includes('ana'), 'no debe registrar el querystring');
});

test('markTiming sin middleware activo no falla', () => {
  const req = { method: 'POST', url: '/x' };
  markTiming(req, 'db');
  assert.equal(describeRequest(req, 500, 10), 'POST /x 500 10ms');
});
