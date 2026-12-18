import { test } from 'node:test';
import assert from 'node:assert/strict';
import { countsFrom, responseTimes } from '../src/services/chatSummary.js';

const at = (min) => new Date(Date.UTC(2026, 11, 18, 12, min));
const m = (direction, min, source = null) => ({ direction, timestamp: at(min), source });

test('mide desde el primer entrante sin contestar hasta la respuesta de una persona', () => {
  const r = responseTimes([m('in', 0), m('in', 2), m('out', 10, 'dashboard'), m('in', 20), m('out', 24, 'phone')]);
  assert.deepEqual(r, { medianSeconds: 420, samples: 2 }); // 10 y 4 min → mediana 7 min
});

test('las automáticas no cuentan como respuesta ni cortan la espera', () => {
  const r = responseTimes([m('in', 0), m('out', 0, 'automation'), m('out', 1, 'schedule'), m('out', 30, 'api')]);
  assert.deepEqual(r, { medianSeconds: 1800, samples: 1 });
});

test('salientes sin un entrante antes no son respuestas; sin respuestas → null', () => {
  assert.deepEqual(responseTimes([m('out', 0, 'dashboard'), m('out', 5, 'dashboard')]), { medianSeconds: null, samples: 0 });
  assert.deepEqual(responseTimes([m('in', 0)]), { medianSeconds: null, samples: 0 });
  assert.deepEqual(responseTimes([]), { medianSeconds: null, samples: 0 });
});

test('mediana con cantidad impar', () => {
  const r = responseTimes([m('in', 0), m('out', 1), m('in', 2), m('out', 12), m('in', 20), m('out', 23)]);
  assert.deepEqual(r, { medianSeconds: 180, samples: 3 });
});

test('totales por dirección y origen', () => {
  const g = (direction, source, n) => ({ direction, source, _count: { _all: n } });
  assert.deepEqual(countsFrom([g('in', null, 10), g('out', 'dashboard', 4), g('out', 'automation', 3), g('out', 'schedule', 1)]), {
    total: 18,
    incoming: 10,
    outgoing: 8,
    automated: 4,
  });
});
