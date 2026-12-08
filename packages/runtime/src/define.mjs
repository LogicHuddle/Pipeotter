const NAME_RE = /^[a-z][a-z0-9-]{0,63}$/;

/**
 * @param {unknown} schema
 * @param {string} field
 */
function assertZodSchema(schema, field) {
  if (
    schema === null ||
    typeof schema !== 'object' ||
    typeof /** @type {{ safeParse?: unknown }} */ (schema).safeParse !==
      'function'
  ) {
    throw new TypeError(`${field} must be a zod schema`);
  }
}

/**
 * @param {*} def
 */
export function defineTool(def) {
  if (def === null || typeof def !== 'object') {
    throw new TypeError('def must be an object');
  }

  const { name, description, inputSchema, reversible, idempotent, run } = def;

  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new TypeError('name must match /^[a-z][a-z0-9-]{0,63}$/');
  }
  if (typeof description !== 'string' || description.length === 0) {
    throw new TypeError('description must be a non-empty string');
  }
  assertZodSchema(inputSchema, 'inputSchema');
  if (typeof reversible !== 'boolean') {
    throw new TypeError('reversible must be a boolean');
  }
  if (idempotent !== undefined && typeof idempotent !== 'boolean') {
    throw new TypeError('idempotent must be a boolean');
  }
  if (typeof run !== 'function') {
    throw new TypeError('run must be a function');
  }

  return Object.freeze({
    name,
    description,
    inputSchema,
    reversible,
    idempotent: idempotent ?? false,
    run,
  });
}

/**
 * @param {{ meta: Record<string, unknown>; run: unknown }} def
 */
export function defineWorkflow(def) {
  if (def === null || typeof def !== 'object') {
    throw new TypeError('def must be an object');
  }

  const { meta: rawMeta, run } = def;
  if (rawMeta === null || typeof rawMeta !== 'object') {
    throw new TypeError('meta must be an object');
  }

  const meta = /** @type {Record<string, unknown>} */ ({ ...rawMeta });

  const { name, description, tools, skills, trigger, inputSchema } = meta;

  if (typeof name !== 'string' || !NAME_RE.test(name)) {
    throw new TypeError('meta.name must match /^[a-z][a-z0-9-]{0,63}$/');
  }
  if (typeof description !== 'string' || description.length === 0) {
    throw new TypeError('meta.description must be a non-empty string');
  }
  if (
    !Array.isArray(tools) ||
    tools.some((t) => typeof t !== 'string')
  ) {
    throw new TypeError('meta.tools must be an array of strings');
  }
  if (skills !== undefined) {
    if (!Array.isArray(skills) || skills.some((s) => typeof s !== 'string')) {
      throw new TypeError('meta.skills must be an array of strings');
    }
    meta.skills = skills;
  } else {
    meta.skills = [];
  }
  if (trigger !== undefined) {
    meta.trigger = trigger;
  } else {
    meta.trigger = { onRequest: true, schedule: null };
  }
  assertZodSchema(inputSchema, 'meta.inputSchema');

  if (typeof run !== 'function') {
    throw new TypeError('run must be a function');
  }

  return Object.freeze({
    meta: Object.freeze(meta),
    run,
  });
}