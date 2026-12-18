/**
 * Resumen de una conversación para la ficha del contacto: cuántos mensajes hay de
 * cada lado, desde cuándo conversan y cuánto se tarda en responder.
 */

const AUTOMATED = new Set(['automation', 'schedule']);

/**
 * Tiempo de respuesta: desde el primer entrante sin contestar hasta la siguiente
 * respuesta de una persona (las automáticas y programadas no cuentan como respuesta,
 * pero tampoco cortan la espera). `messages` en orden cronológico.
 * @returns {{ medianSeconds: number | null, samples: number }}
 */
export function responseTimes(messages) {
  const waits = [];
  let waitingSince = null;
  for (const m of messages) {
    if (m.direction === 'in') {
      waitingSince ??= m.timestamp;
    } else if (!AUTOMATED.has(m.source) && waitingSince) {
      waits.push((m.timestamp.getTime() - waitingSince.getTime()) / 1000);
      waitingSince = null;
    }
  }
  if (!waits.length) return { medianSeconds: null, samples: 0 };
  waits.sort((a, b) => a - b);
  const mid = waits.length >> 1;
  const median = waits.length % 2 ? waits[mid] : (waits[mid - 1] + waits[mid]) / 2;
  return { medianSeconds: Math.round(median), samples: waits.length };
}

/** Totales a partir de un groupBy por dirección y origen. */
export function countsFrom(groups) {
  const counts = { total: 0, incoming: 0, outgoing: 0, automated: 0 };
  for (const g of groups) {
    const n = g._count._all;
    counts.total += n;
    if (g.direction === 'in') counts.incoming += n;
    else {
      counts.outgoing += n;
      if (AUTOMATED.has(g.source)) counts.automated += n;
    }
  }
  return counts;
}
