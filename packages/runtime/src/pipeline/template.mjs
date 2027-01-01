const REF = /\{\{\s*([^{}]*?)\s*\}\}/g;
const ONLY_REF = /^\{\{\s*([^{}]*?)\s*\}\}$/;

/**
 * @param {unknown} value
 * @returns {string[]} Reference paths in strings, arrays and objects, in order.
 */
export function findRefs(value) {
  if (typeof value === 'string') return Array.from(value.matchAll(REF), (match) => match[1]);
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(findRefs);
}

/**
 * @param {string} ref
 * @param {unknown} scope
 */
function lookup(ref, scope) {
  let value = scope;
  for (const key of ref.split('.')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) {
      value = undefined;
      break;
    }
    value = /** @type {Record<string, unknown>} */ (value)[key];
  }
  if (value === undefined) throw new Error(`${ref} has no value`);
  return value;
}

/**
 * Insert earlier values. A string that is only one reference becomes the value
 * itself; inside longer text the value becomes text.
 * @param {unknown} value
 * @param {{ input: object, steps: Record<string, { output: unknown }> }} scope
 * @returns {unknown}
 */
export function fill(value, scope) {
  if (typeof value === 'string') {
    const only = ONLY_REF.exec(value);
    if (only) return lookup(only[1], scope);
    return value.replace(REF, (_, ref) => {
      const found = lookup(ref, scope);
      return typeof found === 'string' ? found : JSON.stringify(found);
    });
  }
  if (Array.isArray(value)) return value.map((item) => fill(item, scope));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, fill(item, scope)]));
}
