/**
 * Cola por clave: las tareas con la misma clave corren de a una y en orden; las de
 * claves distintas, en paralelo. Una tarea que falla no frena a las siguientes.
 */
export function createKeyedQueue() {
  const tails = new Map();

  return {
    run(key, task) {
      const prev = tails.get(key);
      const run = prev ? prev.then(task, task) : Promise.resolve().then(task);
      tails.set(key, run);
      const forget = () => {
        if (tails.get(key) === run) tails.delete(key);
      };
      run.then(forget, forget);
      return run;
    },
    /** Claves con tareas pendientes. */
    get size() {
      return tails.size;
    },
  };
}
