import test from 'node:test';
import assert from 'node:assert/strict';
import { avoidNewLoginPage, paintedQr, qrGate } from '../src/whatsapp/webLogin.js';

/** Página falsa: `route(cookies)` decide dónde cae cada visita. */
function fakePage(route, cookies = []) {
  const page = {
    filtering: false,
    handlers: new Set(),
    visits: 0,
    jar: cookies,
    on: (_, fn) => page.handlers.add(fn),
    off: (_, fn) => page.handlers.delete(fn),
    setRequestInterception: async (on) => void (page.filtering = on),
    goto: async () => {
      assert.equal(page.filtering, true, 'la prueba se hace sin arrancar la aplicación');
      page.visits++;
      page.current = route(page);
    },
    url: () => page.current,
    cookies: async () => page.jar,
    deleteCookie: async (...gone) => void (page.jar = page.jar.filter((c) => !gone.includes(c))),
  };
  return page;
}
const HOME = 'https://web.whatsapp.com/';
const LOGIN = 'https://web.whatsapp.com/login/';

test('avoidNewLoginPage: si ya abre en /, no toca las cookies', async () => {
  const page = fakePage(() => HOME, [{ name: 'wa_ul' }]);
  assert.equal(await avoidNewLoginPage(page), true);
  assert.equal(page.visits, 1);
  assert.equal(page.jar.length, 1);
  assert.equal(page.filtering, false);
  assert.equal(page.handlers.size, 0);
});

test('avoidNewLoginPage: borra sólo la cookie que lo deja en /login/', async () => {
  const page = fakePage((p) => (p.jar.some((c) => c.name === 'wa_ul') ? LOGIN : HOME), [
    { name: 'wa_ul' },
    { name: 'otra' },
  ]);
  assert.equal(await avoidNewLoginPage(page), true);
  assert.equal(page.visits, 2);
  assert.deepEqual(page.jar, [{ name: 'otra' }]);
});

test('avoidNewLoginPage: se rinde tras los intentos y deja de filtrar aunque falle', async () => {
  const page = fakePage(() => LOGIN);
  assert.equal(await avoidNewLoginPage(page, { tries: 3 }), false);
  assert.equal(page.visits, 3);
  const broken = fakePage(() => { throw new Error('sin red'); });
  await assert.rejects(avoidNewLoginPage(broken), /sin red/);
  assert.equal(broken.filtering, false);
});

test('paintedQr: usa el código pintado cuando es el de este ciclo', async () => {
  const shown = [null, 'https://wa.me/settings/linked_devices#2@viejo,a,b', 'https://wa.me/settings/linked_devices#2@nuevo,a,b'];
  const page = { evaluate: async () => (shown.length > 1 ? shown.shift() : shown[0]) };
  assert.equal(await paintedQr(page, '2@nuevo,a,b', { stepMs: 1 }), 'https://wa.me/settings/linked_devices#2@nuevo,a,b');
});

test('paintedQr: sin código pintado, queda el de la librería', async () => {
  const page = { evaluate: async () => { throw new Error('navegando'); } };
  assert.equal(await paintedQr(page, '2@x,a', { timeoutMs: 3, stepMs: 1 }), '2@x,a');
});

test('qrGate sin retención deja pasar cada QR al instante', async () => {
  const gate = qrGate({ holdMs: 0, wait: () => assert.fail('no debe esperar') });
  assert.equal(await gate(), true);
  assert.equal(await gate(), true);
});

test('qrGate retiene desde el primer QR y sólo deja pasar el más nuevo', async () => {
  let t = 1000;
  const waits = [];
  let release;
  const gate = qrGate({
    holdMs: 20_000,
    now: () => t,
    wait: (ms) => { waits.push(ms); return new Promise((r) => { release = r; }); },
  });
  const first = gate();
  t = 6000;
  const firstRelease = release;
  const second = gate();
  t = 21_000;
  firstRelease();
  release();
  assert.deepEqual(waits, [20_000, 15_000]);
  assert.equal(await first, false);
  assert.equal(await second, true);
  // Pasada la retención, los siguientes no esperan
  assert.equal(await gate(), true);
  assert.equal(waits.length, 2);
});
