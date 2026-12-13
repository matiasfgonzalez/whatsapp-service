import { test } from 'node:test';
import assert from 'node:assert/strict';
import { nextOccurrence, zonedTimeToUtc, zonedParts } from '../src/services/recurrence.js';

const AR = 'America/Argentina/Buenos_Aires'; // UTC-3 fijo
const NY = 'America/New_York'; // con horario de verano

const iso = (d) => d?.toISOString() ?? null;

test('zonedTimeToUtc respeta la zona', () => {
  assert.equal(iso(zonedTimeToUtc({ year: 2026, month: 3, day: 10, hour: 9, minute: 0 }, AR)), '2026-03-10T12:00:00.000Z');
  // Hora inexistente (salto de verano en NY): se corre hacia adelante
  const gap = zonedTimeToUtc({ year: 2026, month: 3, day: 8, hour: 2, minute: 30 }, NY);
  assert.equal(zonedParts(gap, NY).hour, 3);
  // Hora repetida (fin del verano): la primera
  assert.equal(iso(zonedTimeToUtc({ year: 2026, month: 11, day: 1, hour: 1, minute: 30 }, NY)), '2026-11-01T05:30:00.000Z');
});

test('diaria: siguiente día a la misma hora local', () => {
  const start = new Date('2026-03-10T12:00:00Z'); // 9:00 AR
  const next = nextOccurrence({ recurrence: 'daily', start, after: start, timeZone: AR });
  assert.equal(iso(next), '2026-03-11T12:00:00.000Z');
});

test('diaria: saltea ocurrencias perdidas (servidor caído)', () => {
  const start = new Date('2026-03-10T12:00:00Z');
  const after = new Date('2026-03-20T15:00:00Z');
  assert.equal(iso(nextOccurrence({ recurrence: 'daily', start, after, timeZone: AR })), '2026-03-21T12:00:00.000Z');
});

test('diaria: mantiene la hora local a través del cambio de horario', () => {
  const start = new Date('2026-03-07T14:00:00Z'); // 9:00 EST
  const next = nextOccurrence({ recurrence: 'daily', start, after: new Date('2026-03-08T00:00:00Z'), timeZone: NY });
  assert.equal(iso(next), '2026-03-08T13:00:00.000Z'); // 9:00 EDT
});

test('días hábiles: del viernes salta al lunes', () => {
  const friday = new Date('2026-03-13T12:00:00Z');
  const next = nextOccurrence({ recurrence: 'weekdays', start: friday, after: friday, timeZone: AR });
  assert.equal(iso(next), '2026-03-16T12:00:00.000Z');
});

test('semanal', () => {
  const start = new Date('2026-03-10T12:00:00Z');
  const after = new Date('2026-03-17T12:00:00Z'); // justo la 2.ª ocurrencia → la siguiente
  assert.equal(iso(nextOccurrence({ recurrence: 'weekly', start, after, timeZone: AR })), '2026-03-24T12:00:00.000Z');
});

test('mensual el 31: último día en meses cortos y vuelve al 31', () => {
  const start = new Date('2026-01-31T12:00:00Z');
  const feb = nextOccurrence({ recurrence: 'monthly', start, after: start, timeZone: AR });
  assert.equal(iso(feb), '2026-02-28T12:00:00.000Z');
  const mar = nextOccurrence({ recurrence: 'monthly', start, after: feb, timeZone: AR });
  assert.equal(iso(mar), '2026-03-31T12:00:00.000Z');
});

test('until corta la serie (inclusive)', () => {
  const start = new Date('2026-03-10T12:00:00Z');
  const until = new Date('2026-03-11T12:00:00Z');
  assert.equal(iso(nextOccurrence({ recurrence: 'daily', start, after: start, timeZone: AR, until })), '2026-03-11T12:00:00.000Z');
  assert.equal(nextOccurrence({ recurrence: 'daily', start, after: until, timeZone: AR, until }), null);
});

test('recurrencia desconocida → null', () => {
  const d = new Date();
  assert.equal(nextOccurrence({ recurrence: 'hourly', start: d, after: d, timeZone: AR }), null);
});

test('nextScheduledItem: arma la próxima ocurrencia de la serie', async () => {
  const { nextScheduledItem } = await import('../src/services/recurrence.js');
  const base = {
    id: 'a', businessId: 'b', to: '549', body: 'hola', createdBy: 'u',
    sendAt: new Date('2026-03-10T12:05:00Z'), // reintento corrido 5 min
    seriesStart: new Date('2026-03-10T12:00:00Z'),
    recurrence: 'weekly', recurrenceUntil: null, seriesId: 's1', timeZone: AR,
  };
  const next = nextScheduledItem(base, new Date('2026-03-10T12:06:00Z'));
  assert.equal(iso(next.sendAt), '2026-03-17T12:00:00.000Z');
  assert.equal(next.seriesId, 's1');
  assert.equal(nextScheduledItem({ ...base, recurrence: null }), null);
  // Primera ocurrencia sin seriesId: la serie toma el id del item
  assert.equal(nextScheduledItem({ ...base, seriesId: null }, base.sendAt).seriesId, 'a');
});
