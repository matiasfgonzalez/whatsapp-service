import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { issueMessage } from '../src/lib/routeHelpers.js';

const first = (schema, value) => issueMessage(schema.safeParse(value).error.issues[0]);

test('errores genéricos de zod en castellano', () => {
  const schema = z.object({ to: z.string(), n: z.number(), when: z.coerce.date() });
  assert.equal(first(schema, {}), 'Campo "to" es obligatorio');
  assert.equal(first(schema, { to: 1 }), 'Campo "to": tipo inválido (se esperaba string)');
  assert.equal(first(schema, { to: 'x', n: 1, when: 'nunca' }), 'Campo "when": fecha inválida');
});

test('los mensajes propios del esquema se respetan', () => {
  assert.equal(first(z.object({ a: z.string().min(2, 'Muy corto') }), { a: 'x' }), 'Muy corto');
});
