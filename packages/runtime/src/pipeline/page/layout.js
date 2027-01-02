// Where the cards of a pipeline go. No DOM in here.

/** The cards that are no step. Step ids cannot have a ">". */
export const INPUT = '>input';
export const RESULT = '>result';

const REF = /\{\{\s*([^{}]*?)\s*\}\}/g;

/**
 * The cards in rows. A step with a `stage` starts a new one, and a stage with more
 * than `perLane` cards goes on in a row without a title.
 * @param {Array<{ id: string, stage?: string }>} steps
 * @param {number} perLane
 * @returns {Array<{ title: string, ids: string[] }>}
 */
export function makeLanes(steps, perLane) {
  /** @type {Array<{ title: string, ids: string[] }>} */
  const stages = [{ title: (steps[0] && steps[0].stage) || '', ids: [INPUT] }];
  for (const step of steps) {
    const current = stages[stages.length - 1];
    if (step.stage && step.stage !== current.title) stages.push({ title: step.stage, ids: [step.id] });
    else current.ids.push(step.id);
  }
  stages[stages.length - 1].ids.push(RESULT);

  return stages.flatMap(({ title, ids }) => {
    const rows = [];
    // One card alone in a row looks lost, so the last row takes one from the row before it.
    for (let at = 0; at < ids.length;) {
      const left = ids.length - at;
      const count = left === perLane + 1 && perLane > 2 ? perLane - 1 : Math.min(perLane, left);
      rows.push({ title: at === 0 ? title : '', ids: ids.slice(at, at + count) });
      at += count;
    }
    return rows;
  });
}

function textsIn(value) {
  if (typeof value === 'string') return [value];
  if (value === null || typeof value !== 'object') return [];
  return Object.values(value).flatMap(textsIn);
}

/**
 * The cards whose text or files a step uses.
 * @param {{ input: unknown, files?: string[] }} step
 * @returns {string[]}
 */
export function usedBy(step) {
  const used = new Set(step.files || []);
  for (const text of textsIn(step.input)) {
    for (const [, ref] of text.matchAll(REF)) {
      const [root, name] = ref.split('.');
      if (root === 'input') used.add(INPUT);
      else if (root === 'steps' && name) used.add(name);
    }
  }
  return [...used];
}
