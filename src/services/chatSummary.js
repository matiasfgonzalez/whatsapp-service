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

/**
 * Mediana del tiempo de respuesta de una persona en todas las conversaciones del
 * usuario desde `since`, en una consulta. Mismo criterio que `responseTimes`: cada
 * respuesta humana cierra un tramo; el tramo mide desde su primer entrante. Las
 * automáticas y programadas no cuentan ni cortan.
 * @returns {Promise<{ medianSeconds: number | null, samples: number }>}
 */
export async function responseStats(db, { userId, businessId = null, since, ignoredTypes }) {
  const [row] = await db.$queryRaw`
    WITH m AS (
      SELECT m.chat_id, m."timestamp", m.id, m.direction,
             (m.direction = 'out' AND COALESCE(m.source, '') NOT IN ('automation', 'schedule')) AS human
      FROM messages m
      JOIN businesses b ON b.id = m.business_id
      WHERE b.user_id = ${userId} AND b.active
        AND (${businessId}::text IS NULL OR b.business_id = ${businessId})
        AND m."timestamp" >= ${since}
        AND NOT (m.type = ANY(${ignoredTypes}))
    ),
    g AS (
      SELECT *, SUM(human::int) OVER (PARTITION BY chat_id ORDER BY "timestamp", id) - human::int AS grp
      FROM m
    ),
    waits AS (
      SELECT EXTRACT(EPOCH FROM (MIN("timestamp") FILTER (WHERE human) - MIN("timestamp") FILTER (WHERE direction = 'in'))) AS secs
      FROM g
      GROUP BY chat_id, grp
      HAVING bool_or(human) AND bool_or(direction = 'in')
    )
    SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS median, COUNT(*)::int AS samples FROM waits`;
  return {
    medianSeconds: row?.samples ? Math.round(Number(row.median)) : null,
    samples: row?.samples ?? 0,
  };
}

/**
 * Desde cuándo espera cada conversación con no leídos del usuario: el primer mensaje del
 * cliente después de la última respuesta de una persona (las automáticas y programadas
 * no cuentan como respuesta). No depende de la página, así que corre en paralelo con la
 * lista; toma las `limit` con no leídos más recientes (las demás caen en `lastMessageAt`).
 * Usa el índice (chat_id, timestamp).
 * @returns {Promise<Map<string, Date>>} sólo las que tienen algo sin responder
 */
export async function waitingSince(db, { userId, businessId = null, ignoredTypes, limit = 300 }) {
  const rows = await db.$queryRaw`
    SELECT c.id,
      (SELECT MIN(m."timestamp") FROM messages m
        WHERE m.chat_id = c.id AND m.direction = 'in' AND NOT (m.type = ANY(${ignoredTypes}))
          AND m."timestamp" > COALESCE(
            (SELECT MAX(o."timestamp") FROM messages o
              WHERE o.chat_id = c.id AND o.direction = 'out'
                AND COALESCE(o.source, '') NOT IN ('automation', 'schedule')),
            '-infinity'::timestamp)) AS since
    FROM chats c
    JOIN businesses b ON b.id = c.business_id
    WHERE b.user_id = ${userId} AND b.active
      AND (${businessId}::text IS NULL OR b.business_id = ${businessId})
      AND c.unread_count > 0
    ORDER BY c.last_message_at DESC NULLS LAST
    LIMIT ${limit}`;
  return new Map(rows.filter((r) => r.since).map((r) => [r.id, new Date(r.since)]));
}
