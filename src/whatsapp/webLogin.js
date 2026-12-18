import fs from 'node:fs';
import path from 'node:path';
import pkg from 'whatsapp-web.js';

const { LocalAuth } = pkg;

const WEB_URL = 'https://web.whatsapp.com/';
// WhatsApp reparte a los visitantes entre dos páginas de vinculación y lo recuerda acá
const PAGE_COOKIES = new Set(['wa_ul', 'wa_lang_pref']);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const onNewLoginPage = (url) => new URL(url).pathname.startsWith('/login');

/**
 * Asegura que WhatsApp Web abra en "/". A parte de los perfiles los manda a "/login/",
 * una página sin los módulos que usa whatsapp-web.js 1.34.8: el QR no llega nunca, y
 * reintentar no sirve porque la cookie deja al perfil siempre ahí. Sin la cookie, vuelve
 * a sortear. En estas visitas sólo se deja pasar el documento, para no arrancar la
 * aplicación dos veces. (Apagar JavaScript no sirve: la página se va a su versión noscript.)
 *
 * La vinculación no depende de estas cookies (vive en IndexedDB).
 * @returns {Promise<boolean>} si quedó en la página que la librería entiende
 */
export async function avoidNewLoginPage(page, { tries = 6 } = {}) {
  const onlyDocument = (req) =>
    (req.isNavigationRequest() ? req.continue() : req.abort()).catch(() => {});
  page.on('request', onlyDocument);
  await page.setRequestInterception(true);
  try {
    for (let i = 0; i < tries; i++) {
      await page.goto(WEB_URL, {
        waitUntil: 'domcontentloaded',
        timeout: 60_000,
        referer: 'https://whatsapp.com/',
      });
      if (!onNewLoginPage(page.url())) return true;
      const cookies = (await page.cookies(WEB_URL)).filter((c) => PAGE_COOKIES.has(c.name));
      if (cookies.length) await page.deleteCookie(...cookies);
    }
    return false;
  } finally {
    await page.setRequestInterception(false);
    page.off('request', onlyDocument);
  }
}

/**
 * El código que muestra la página. Desde fines de 2026 es un enlace
 * (https://wa.me/settings/linked_devices#2@…) y hay teléfonos que rechazan el que arma
 * la librería con las mismas partes. Espera a que la página pinte el de este ciclo; si no
 * aparece, devuelve el de la librería.
 */
export async function paintedQr(page, qr, { timeoutMs = 4000, stepMs = 200 } = {}) {
  const ref = qr.split(',')[0];
  for (let waited = 0; waited <= timeoutMs; waited += stepMs) {
    const painted = await page
      .evaluate(() => document.querySelector('[data-ref]')?.getAttribute('data-ref') ?? null)
      .catch(() => null);
    if (painted?.includes(ref)) return painted;
    await sleep(stepMs);
  }
  return qr;
}

/**
 * Al restaurar una línea ya vinculada, WhatsApp Web informa "sin vincular" unos
 * segundos antes de leer la sesión guardada, y la librería pide un QR que no hace
 * falta escanear. El portón retiene los QR hasta `holdMs` desde el primero y sólo
 * deja pasar el más nuevo. Con `holdMs` 0 no retiene nada.
 * @returns {() => Promise<boolean>} resuelve si este QR sigue siendo el último
 */
export function qrGate({ holdMs, now = Date.now, wait = sleep }) {
  let seq = 0;
  let until = 0;
  return async () => {
    const mine = ++seq;
    if (holdMs > 0 && !until) until = now() + holdMs;
    const left = until - now();
    if (left > 0) await wait(left);
    return mine === seq;
  };
}

/** LocalAuth que deja el navegador en condiciones antes de que la librería abra WhatsApp. */
export class LineAuth extends LocalAuth {
  async beforeBrowserInitialized() {
    await super.beforeBrowserInitialized();
    // Pestañas de la vez anterior: Chromium las reabre, y con dos WhatsApp en el mismo
    // perfil la página se bloquea con "está abierto en otra ventana"
    await fs.promises
      .rm(path.join(this.userDataDir, 'Default', 'Sessions'), { recursive: true, force: true })
      .catch(() => {});
  }

  async afterBrowserInitialized() {
    await super.afterBrowserInitialized();
    try {
      const ok = await avoidNewLoginPage(this.client.pupPage);
      if (!ok) console.warn(`⚠️  ${this.clientId}: WhatsApp insiste con su página de vinculación nueva`);
    } catch (err) {
      // Sin red o navegador cerrado: que la librería lo intente e informe el error
      console.warn(`⚠️  ${this.clientId}: no se pudo preparar WhatsApp Web: ${err.message}`);
    }
  }
}
