/**
 * Pull a JSON value out of a brain reply.
 * A ```json or bare ``` fence wins when present; otherwise the first
 * balanced top-level `{…}` is taken (string-aware). Task 9 covers the
 * remaining prompt builders in this module.
 *
 * @param {string} text
 * @returns {{ ok: true, value: unknown } | { ok: false, error: string }}
 */
export function extractJson(text) {
  const source = typeof text === 'string' ? text : '';
  const fenced = fencedBody(source);
  const raw = fenced ?? firstBalancedObject(source);
  if (raw == null) return { ok: false, error: 'no JSON object found' };
  try {
    return { ok: true, value: JSON.parse(raw) };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}

/**
 * @param {string} text
 * @returns {string | null}
 */
function fencedBody(text) {
  const re = /```([^\n`]*)\n?([\s\S]*?)```/g;
  let match;
  while ((match = re.exec(text)) !== null) {
    const info = match[1].trim().toLowerCase();
    if (info === '' || info === 'json') return match[2].trim();
  }
  return null;
}

/**
 * First `{…}` whose braces balance, ignoring braces inside JSON strings.
 *
 * @param {string} text
 * @returns {string | null}
 */
function firstBalancedObject(text) {
  for (let start = text.indexOf('{'); start !== -1; start = text.indexOf('{', start + 1)) {
    const slice = balancedFrom(text, start);
    if (slice != null) return slice;
  }
  return null;
}

/**
 * @param {string} text
 * @param {number} start
 * @returns {string | null}
 */
function balancedFrom(text, start) {
  let depth = 0;
  let inString = false;
  let escape = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === '\\') {
        escape = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) return text.slice(start, i + 1);
    }
  }
  return null;
}
