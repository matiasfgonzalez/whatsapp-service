import { z } from 'zod';

/**
 * zod con los mensajes genéricos en castellano. Los propios de cada esquema
 * ("El nombre es obligatorio") tienen prioridad sobre estos.
 *
 * Los esquemas importan `z` de acá, así la configuración siempre está aplicada.
 */
const TYPES = { string: 'texto', number: 'número', int: 'número entero', boolean: 'verdadero o falso', array: 'lista', object: 'objeto' };
const plural = (n, one, many) => `${n} ${n === 1 || n === 1n ? one : many}`;
const size = (issue, n) =>
  issue.origin === 'string' ? plural(n, 'carácter', 'caracteres') : issue.origin === 'array' ? plural(n, 'elemento', 'elementos') : `${n}`;

export function genericMessage(issue) {
  const name = issue.path?.at(-1);
  const field = typeof name === 'string' ? `Campo "${name}"` : null;
  const say = (text) => `${field ?? 'Un valor'}: ${text}`;
  switch (issue.code) {
    case 'invalid_type':
      if (issue.expected === 'date') return say('fecha inválida');
      if (issue.input == null) return field ? `${field} es obligatorio` : 'Falta un campo';
      return say(`tipo inválido (se esperaba ${TYPES[issue.expected] ?? issue.expected})`);
    case 'too_big':
      return say(`el máximo es ${size(issue, issue.maximum)}`);
    case 'too_small':
      return say(`el mínimo es ${size(issue, issue.minimum)}`);
    case 'invalid_value':
      return issue.input == null && field ? `${field} es obligatorio` : say(`tiene que ser ${issue.values.join(', ')}`);
    default:
      return undefined; // lo resuelve el idioma
  }
}

z.config({ ...z.locales.es(), customError: genericMessage });

export { z };
