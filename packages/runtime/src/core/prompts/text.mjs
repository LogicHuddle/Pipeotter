/**
 * Join prompt sections with one blank line. Empty sections are dropped.
 * @param {Array<string | null | undefined | false>} parts
 * @returns {string}
 */
export function joinSections(parts) {
  return parts.filter((part) => typeof part === 'string' && part.length > 0).join('\n\n');
}

/**
 * @param {unknown} tools
 * @returns {Array<{ name: string, description?: string, reversible?: boolean, inputSchema?: unknown }>}
 */
export function listTools(tools) {
  if (tools == null) return [];
  /** @type {Array<{ name: string }>} */
  let values;
  if (tools instanceof Map) values = [...tools.values()];
  else if (Array.isArray(tools)) values = [...tools];
  else if (typeof tools === 'object') values = Object.values(tools);
  else return [];
  return values.sort((a, b) => compareName(a?.name, b?.name));
}

/**
 * @param {unknown} a
 * @param {unknown} b
 */
function compareName(a, b) {
  const left = String(a ?? '');
  const right = String(b ?? '');
  if (left < right) return -1;
  if (left > right) return 1;
  return 0;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function summaryText(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value === 'object') {
    const record = /** @type {{ summary?: unknown, text?: unknown }} */ (value);
    if (typeof record.summary === 'string') return record.summary;
    if (typeof record.text === 'string') return record.text;
  }
  if (value == null) return '';
  return String(value);
}

/**
 * @param {unknown} stepSummaries
 * @returns {Array<{ id: string, summary: string }>}
 */
export function summaryEntries(stepSummaries) {
  if (stepSummaries == null) return [];
  if (stepSummaries instanceof Map) {
    return [...stepSummaries.entries()].map(([id, value]) => ({
      id: String(id),
      summary: summaryText(value),
    }));
  }
  if (Array.isArray(stepSummaries)) {
    return stepSummaries.map((item) => {
      if (typeof item === 'string') return { id: '', summary: item };
      const record = /** @type {{ id?: unknown, stepId?: unknown }} */ (item);
      const id = record.id ?? record.stepId ?? '';
      return { id: String(id), summary: summaryText(item) };
    });
  }
  if (typeof stepSummaries === 'object') {
    return Object.entries(stepSummaries).map(([id, value]) => ({
      id,
      summary: summaryText(value),
    }));
  }
  return [];
}

/**
 * Bullets for checker step context. Empty input is "(none)".
 * @param {unknown} stepSummaries
 * @returns {string}
 */
export function summaryBullets(stepSummaries) {
  const lines = summaryEntries(stepSummaries).map((entry) => `- ${entry.id}: ${entry.summary}`);
  if (lines.length === 0) return '(none)';
  return lines.join('\n');
}

/** @type {Record<string, string>} */
const MARKERS = {
  done: '[x]',
  current: '[>]',
  pending: '[ ]',
  failed: '[!]',
};

/**
 * @param {{ id: string, status?: string }} step
 * @param {{ id?: string } | null | undefined} current
 * @param {Set<string>} doneIds
 * @returns {string}
 */
export function planMarker(step, current, doneIds) {
  if (typeof step.status === 'string' && MARKERS[step.status]) return MARKERS[step.status];
  if (current && step.id === current.id) return '[>]';
  if (doneIds.has(step.id)) return '[x]';
  return '[ ]';
}

/**
 * @param {unknown} value
 * @returns {string}
 */
export function renderJson(value) {
  if (value === undefined) return '';
  const text = JSON.stringify(value, null, 2);
  return text ?? '';
}

/**
 * @param {unknown} collection
 * @returns {unknown[]}
 */
export function collectionValues(collection) {
  if (collection == null) return [];
  if (collection instanceof Map) return [...collection.values()];
  if (Array.isArray(collection)) return collection;
  if (typeof collection === 'object') return Object.values(collection);
  return [];
}
