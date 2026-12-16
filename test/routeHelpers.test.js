import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from '../src/lib/validation.js';

const first = (schema, value) => schema.safeParse(value).error.issues[0].message;

test('errores genéricos de zod en castellano', () => {
  const schema = z.object({ to: z.string(), n: z.number(), when: z.coerce.date() });
  assert.equal(first(schema, {}), 'Campo "to" es obligatorio');
  assert.equal(first(schema, { to: null }), 'Campo "to" es obligatorio');
  assert.equal(first(schema, { to: 1 }), 'Campo "to": tipo inválido (se esperaba texto)');
  assert.equal(first(schema, { to: 'x', n: 1, when: 'nunca' }), 'Campo "when": fecha inválida');
  assert.equal(first(z.object({ a: z.number().int().max(6) }), { a: 9 }), 'Campo "a": el máximo es 6');
  assert.equal(first(z.object({ a: z.string().min(1) }), { a: '' }), 'Campo "a": el mínimo es 1 carácter');
  assert.equal(first(z.object({ a: z.array(z.string()).max(2) }), { a: ['', '', ''] }), 'Campo "a": el máximo es 2 elementos');
  assert.equal(first(z.object({ a: z.enum(['x', 'y']) }), { a: 'z' }), 'Campo "a": tiene que ser x, y');
});

test('los mensajes propios del esquema se respetan', () => {
  assert.equal(first(z.object({ a: z.string().min(2, 'Muy corto') }), { a: 'x' }), 'Muy corto');
});
