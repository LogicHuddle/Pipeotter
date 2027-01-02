import { isMap, isScalar, isSeq, parseDocument, visit } from 'yaml';
import { LOOK_KEYS } from './load.mjs';

/** What is allowed in an id, which leaves room for the number of a copy. */
const MAX_NAME = 64;
const FRONTMATTER = /^\uFEFF?---[^\n]*\n[\s\S]*?\n---[ \t]*(?=\r?\n|$)/;

/**
 * @typedef {Object} StepValues What the page knows about a step; a missing key stays as it is.
 * @property {string} id
 * @property {string} agent
 * @property {'ask' | 'skill' | 'workflow'} kind
 * @property {string | null} [name]
 * @property {unknown} input
 * @property {string[]} [files]
 * @property {string} [stage]
 * @property {string} [icon]
 * @property {string} [summary]
 */

/**
 * @typedef {{ type: 'info', description?: string, output?: string, input?: Array<{ name: string, label: string, was?: string }> }
 *   | { type: 'step', id: string | null, after?: string | null, step: StepValues }
 *   | { type: 'copy-step', id: string }
 *   | { type: 'remove-step', id: string }} Change
 */

/**
 * @param {string} code
 * @param {string} message
 */
export function editError(code, message) {
  return Object.assign(new Error(message), { code });
}

function byHand() {
  return editError('edit_by_hand', 'this file is written in a way the page cannot change. Change it in an editor');
}

/**
 * @param {string} name
 * @param {Iterable<string>} taken
 */
export function copyName(name, taken) {
  const known = new Set(taken);
  const base = name.replace(/-\d+$/, '');
  for (let number = 2; ; number += 1) {
    const end = `-${number}`;
    const copy = base.slice(0, MAX_NAME - end.length) + end;
    if (!known.has(copy)) return copy;
  }
}

/** @param {string} text */
function open(text) {
  const doc = parseDocument(text, { logLevel: 'error' });
  if (doc.errors.length > 0 || !isMap(doc.contents)) throw byHand();
  visit(doc, {
    // With these, a change in one place would also change another.
    Alias() { throw byHand(); },
    Pair(_, pair) { if (isScalar(pair.key) && pair.key.value === '<<') throw byHand(); },
  });
  return doc;
}

/**
 * The document as text, indented as it was.
 * @param {import('yaml').Document} doc
 * @param {string} before
 */
function write(doc, before) {
  const indent = /^( +)\S/m.exec(before)?.[1].length ?? 2;
  const text = doc.toString({
    lineWidth: 0,
    flowCollectionPadding: /[:-] [[{][ \t]/.test(before),
    indent: Math.min(Math.max(indent, 2), 8),
    indentSeq: !/^steps:[^\n]*\n(?:[ \t]*(?:#[^\n]*)?\n)*-/m.test(before.replaceAll('\r\n', '\n')),
  });
  return before.includes('\r\n') ? text.replace(/\r?\n/g, '\r\n') : text;
}

/**
 * Set a key, or remove it when the value is empty. A value that stays the same keeps its spelling.
 * @param {import('yaml').Document} doc
 * @param {import('yaml').YAMLMap} map
 * @param {string} key
 * @param {unknown} value Undefined leaves it alone.
 */
function put(doc, map, key, value) {
  if (value === undefined) return;
  const empty = value === null || value === '' || (typeof value === 'object' && Object.keys(value).length === 0);
  if (empty) {
    map.delete(key);
    return;
  }
  const node = /** @type {*} */ (map.get(key, true));
  if (node && JSON.stringify(node.toJS(doc)) === JSON.stringify(value)) return;
  if (isScalar(node) && typeof value === 'string') {
    node.value = value;
    if (value.includes('\n')) node.type = 'BLOCK_LITERAL';
    else if (String(node.type).startsWith('BLOCK')) node.type = 'PLAIN';
    return;
  }
  const made = /** @type {*} */ (doc.createNode(value));
  if (typeof value === 'string' && value.includes('\n')) made.type = 'BLOCK_LITERAL';
  map.set(key, made);
}

/**
 * Give every `{{root.name}}` the new name.
 * @param {import('yaml').Document} doc
 * @param {'input' | 'steps'} root
 * @param {Map<string, string>} names Old to new.
 */
function renameRefs(doc, root, names) {
  const ref = new RegExp(`(\\{\\{\\s*${root}\\.)([^\\s.{}]+)`, 'g');
  visit(doc, {
    Scalar(key, node) {
      if (key === 'key' || typeof node.value !== 'string' || !node.value.includes('{{')) return;
      node.value = node.value.replace(ref, (all, start, name) => start + (names.get(name) ?? name));
    },
  });
}

/**
 * @param {import('yaml').Document} doc
 * @param {Extract<Change, { type: 'info' }>} change
 */
function changeInfo(doc, { description, output, input }) {
  const root = /** @type {import('yaml').YAMLMap} */ (doc.contents);
  put(doc, root, 'description', description);
  if (input) {
    const names = input.map((item) => item.name);
    const twice = names.find((name, i) => names.indexOf(name) !== i);
    if (twice !== undefined) throw editError('not_valid', `input "${twice}" is there twice`);
    const old = root.get('input', true);
    if (old && !isMap(old)) throw byHand();
    const map = /** @type {import('yaml').YAMLMap} */ (old ?? doc.createNode({}));
    // Found by their old names before any gets a new one, as two can swap.
    const known = new Map(map.items.map((pair) => [String(pair.key), pair]));
    const pairs = input.map(({ name, label, was }) => {
      const pair = (was !== undefined && known.get(was)) || doc.createPair(name, label);
      if (isScalar(pair.key)) pair.key.value = name;
      if (isScalar(pair.value)) pair.value.value = label;
      else pair.value = doc.createNode(label);
      return pair;
    });
    renameRefs(doc, 'input', new Map(input.flatMap(({ name, was }) => (was === undefined ? [] : [[was, name]]))));
    map.items = pairs;
    if (pairs.length === 0) root.delete('input');
    else if (!old) {
      // Where people look for it: before the steps.
      const at = root.items.findIndex((pair) => String(pair.key) === 'steps');
      root.items.splice(at, 0, doc.createPair('input', null));
      root.set('input', map);
    }
  }
  put(doc, root, 'output', output);
}

/** @param {import('yaml').YAMLMap} map */
const idOf = (map) => String(map.get('id'));

/**
 * @param {import('yaml').YAMLSeq<import('yaml').YAMLMap>} steps
 * @param {string} id
 */
function findStep(steps, id) {
  const at = steps.items.findIndex((item) => idOf(item) === id);
  if (at < 0) throw editError('unknown_step', `unknown step: ${id}`);
  return at;
}

/**
 * Take a step out. When it starts a stage, the next step of that stage does so instead.
 * @param {import('yaml').YAMLSeq<import('yaml').YAMLMap>} steps
 * @param {number} at
 * @returns {string | undefined} The stage that was handed on.
 */
function takeOut(steps, at) {
  const [step] = steps.items.splice(at, 1);
  const next = steps.items[at];
  const stage = step.get('stage');
  if (typeof stage !== 'string' || !next || next.has('stage')) return undefined;
  next.set('stage', stage);
  return stage;
}

/**
 * @param {import('yaml').Document} doc
 * @param {import('yaml').YAMLMap} map
 * @param {StepValues} values
 */
function fillStep(doc, map, values) {
  put(doc, map, 'id', values.id);
  put(doc, map, 'agent', values.agent);
  const work = /** @type {Record<string, unknown>} */ ({
    ask: { ask: values.input },
    skill: { skill: values.name, task: values.input },
    workflow: { workflow: values.name, input: values.input },
  }[values.kind]);
  if (!work) throw editError('not_valid', 'a step must be an ask, a skill or a workflow');
  for (const key of ['ask', 'skill', 'task', 'workflow', 'input']) {
    if (Object.hasOwn(work, key)) put(doc, map, key, work[key]);
    else map.delete(key);
  }
  put(doc, map, 'files', values.files);
  for (const key of LOOK_KEYS) put(doc, map, key, values[/** @type {'stage'} */ (key)]);
}

/**
 * A pipeline file with one change made. Comments and everything else stay.
 * Whether the result makes sense is for the loader to say.
 * @param {string} text
 * @param {Change} change
 * @returns {string}
 */
export function changePipeline(text, change) {
  const doc = open(text);
  if (change.type === 'info') {
    changeInfo(doc, change);
    return write(doc, text);
  }
  const steps = /** @type {import('yaml').YAMLSeq<import('yaml').YAMLMap>} */ (doc.get('steps', true));
  if (!isSeq(steps) || !steps.items.every((item) => isMap(item))) throw byHand();

  if (change.type === 'remove-step') {
    takeOut(steps, findStep(steps, change.id));
  } else if (change.type === 'copy-step') {
    const at = findStep(steps, change.id);
    const values = steps.items[at].toJS(doc);
    delete values.stage;
    values.id = copyName(change.id, steps.items.map(idOf));
    steps.items.splice(at + 1, 0, /** @type {*} */ (doc.createNode(values)));
  } else if (change.type === 'step') {
    const values = { ...change.step };
    let step = /** @type {import('yaml').YAMLMap} */ (/** @type {unknown} */ (doc.createNode({})));
    if (change.id !== null) {
      const at = findStep(steps, change.id);
      step = steps.items[at];
      const before = at === 0 ? null : idOf(steps.items[at - 1]);
      if (change.after !== undefined && change.after !== before) {
        const handedOn = takeOut(steps, at);
        if (handedOn !== undefined && (values.stage ?? handedOn) === handedOn) values.stage = '';
        steps.items.splice(change.after === null ? 0 : findStep(steps, change.after) + 1, 0, step);
      }
    } else {
      const at = change.after === undefined ? steps.items.length : change.after === null ? 0 : findStep(steps, change.after) + 1;
      step.spaceBefore = at > 0 && Boolean(steps.items[1]?.spaceBefore);
      steps.items.splice(at, 0, step);
    }
    fillStep(doc, step, values);
    if (change.id !== null && change.id !== values.id) {
      renameRefs(doc, 'steps', new Map([[change.id, values.id]]));
      for (const item of steps.items) {
        const files = item.get('files', true);
        if (!isSeq(files)) continue;
        for (const file of files.items) if (isScalar(file) && file.value === change.id) file.value = values.id;
      }
    }
  } else {
    throw editError('not_valid', 'unknown change');
  }
  return write(doc, text);
}

/**
 * The same pipeline under another name.
 * @param {string} text
 * @param {string} name
 */
export function renamePipeline(text, name) {
  const doc = open(text);
  doc.set('name', name);
  return write(doc, text);
}

/**
 * @param {string} name
 * @param {string} agent
 */
export function newPipeline(name, agent) {
  return `name: ${JSON.stringify(name)}
input:
  topic: What it is about
steps:
  - id: draft
    agent: ${JSON.stringify(agent)}
    ask: "Write a short text about {{input.topic}}."
`;
}

/**
 * @param {string} name
 * @param {string} body
 */
export function newAgent(name, body) {
  return `---
format: 1
name: ${JSON.stringify(name)}
brains:
  maker: claude-code/sonnet
  checker: claude-code/opus
  fast: claude-code/haiku
---
${body.trim()}
`;
}

/**
 * An AGENT.md or SKILL.md with other text below its settings.
 * @param {string} text
 * @param {string} body
 */
export function changeBody(text, body) {
  const settings = FRONTMATTER.exec(text)?.[0];
  if (settings === undefined) throw byHand();
  const made = `${settings}\n${body.trim()}\n`.replace(/\r?\n/g, '\n');
  return text.includes('\r\n') ? made.replaceAll('\n', '\r\n') : made;
}
