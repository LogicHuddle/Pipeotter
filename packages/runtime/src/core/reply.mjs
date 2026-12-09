/**
 * Pull a JSON value out of a brain reply.
 * A ```json or bare ``` fence wins when present; otherwise the first
 * balanced top-level `{…}` is taken (string-aware). Prompt text lives in
 * `core/prompts/`.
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

/**
 * First three zod issues, as `path: message` joined by `; `.
 * A string or an Error without `issues` is used as the message itself
 * (the brain registry already formats BrainError that way).
 *
 * @param {unknown} error
 * @returns {string}
 */
function formatIssues(error) {
  if (typeof error === 'string') return error;
  const issues = /** @type {{ issues?: Array<{ path?: Array<string | number>, message?: string }> } | null} */ (
    error
  )?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues
      .slice(0, 3)
      .map((issue) => {
        const path = (issue.path ?? []).map((segment) => String(segment)).join('.');
        const message = issue.message ?? 'invalid';
        return path ? `${path}: ${message}` : message;
      })
      .join('; ');
  }
  if (error instanceof Error && error.message) return error.message;
  if (
    error &&
    typeof error === 'object' &&
    typeof /** @type {{ message?: unknown }} */ (error).message === 'string'
  ) {
    return /** @type {{ message: string }} */ (error).message;
  }
  return String(error ?? 'invalid reply');
}

/**
 * Appendix B.10. Appended once when a reply fails schema validation.
 * @param {unknown} zodError ZodError, BrainError, or an already formatted message
 * @returns {string}
 */
export function correctionPrompt(zodError) {
  const message = formatIssues(zodError);
  return `Your previous reply was not valid: ${message}.\nReply again with JSON matching the required shape exactly.`;
}

/**
 * Extract JSON from a reply and validate it. Drivers without native
 * structured output use this after appending the B.9 fallback prompt.
 *
 * @param {string} text
 * @param {{ safeParse: (value: unknown) => { success: true, data: unknown } | { success: false, error: unknown } }} schema
 * @returns {{ ok: true, value: unknown } | { ok: false, error: string }}
 */
export function parseReply(text, schema) {
  const extracted = extractJson(text);
  if (!extracted.ok) return extracted;
  const parsed = schema.safeParse(extracted.value);
  if (!parsed.success) return { ok: false, error: formatIssues(parsed.error) };
  return { ok: true, value: parsed.data };
}
