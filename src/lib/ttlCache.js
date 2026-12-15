/**
 * Caché en memoria con vencimiento, pensada para lecturas que se repiten en cada
 * petición (quién es el dueño de un token, por ejemplo).
 *
 * - Las lecturas simultáneas de la misma clave comparten una sola carga.
 * - `null`/`undefined` no se guardan: lo que no existe se vuelve a consultar.
 * - Invalidar también descarta las cargas en curso: un valor leído antes de la
 *   invalidación nunca queda guardado después.
 */
export class TtlCache {
  /** @param {{ ttlMs: number, max?: number, now?: () => number }} opts */
  constructor({ ttlMs, max = 5000, now = Date.now }) {
    this.ttlMs = ttlMs;
    this.max = max;
    this.now = now;
    this.entries = new Map(); // clave → { value, expiresAt }
    this.loading = new Map(); // clave → Promise
  }

  get(key) {
    const hit = this.entries.get(key);
    if (!hit) return undefined;
    if (this.now() >= hit.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return hit.value;
  }

  set(key, value) {
    this.entries.delete(key); // reinsertar: las más viejas quedan primero
    this.entries.set(key, { value, expiresAt: this.now() + this.ttlMs });
    if (this.entries.size > this.max) this.entries.delete(this.entries.keys().next().value);
  }

  /** Devuelve el valor guardado o lo carga con `loader` (una sola vez si hay varios pedidos). */
  async load(key, loader) {
    const hit = this.get(key);
    if (hit !== undefined) return hit;
    const pending = this.loading.get(key);
    if (pending) return pending;

    const promise = (async () => {
      try {
        await null; // `promise` ya asignada aunque el loader falle en el acto
        const value = await loader();
        // Si se invalidó mientras cargaba, esta carga ya no es la vigente: no se guarda
        if (value != null && this.loading.get(key) === promise) this.set(key, value);
        return value;
      } finally {
        if (this.loading.get(key) === promise) this.loading.delete(key);
      }
    })();
    this.loading.set(key, promise);
    return promise;
  }

  delete(key) {
    this.entries.delete(key);
    this.loading.delete(key);
  }

  /** Invalida las entradas que cumplan `predicate(value)`, y todas las cargas en curso. */
  deleteWhere(predicate) {
    for (const [key, { value }] of this.entries) if (predicate(value)) this.entries.delete(key);
    this.loading.clear();
  }

  clear() {
    this.entries.clear();
    this.loading.clear();
  }
}
