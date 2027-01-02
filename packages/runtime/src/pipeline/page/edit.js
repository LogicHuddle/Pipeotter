// The forms that change steps, pipelines, agents and skills. Each keeps what was typed until it is saved.
import { button, el, icon } from './dom.js';
import { STEP_ICONS } from './icons.js';
import { usedBy } from './layout.js';

/** What can be chosen besides the cards. Step ids cannot have a ">". */
export const NEW_STEP = '>new';
export const DRAFT = '>draft';
export const SETTINGS = '>settings';
export const AGENT = '>agent';

/** Unsaved values by form: `{ base, values }`, with the saved values they started from as JSON. */
const drafts = new Map();
let nextId = 0;

/** A name as files and ids have it: "My Reel" becomes "my-reel". */
export function slug(text) {
  return text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 64);
}

export function hasDraft(key) { return drafts.has(key); }
/** @param {string} start Such as all forms of one pipeline. */
export function countDrafts(start) { return [...drafts.keys()].filter((key) => key.startsWith(start)).length; }
export const stepKey = (pipeline, id) => 'pipeline ' + pipeline + ' ' + id;

// ---------- parts of a form ----------
function field(label, control, hint) {
  const node = el('div', 'field');
  const title = el('label', '', label);
  control.id = control.id || 'edit-' + (nextId += 1);
  title.htmlFor = control.id;
  node.append(title, control);
  if (hint) {
    const note = el('p', 'hint', hint);
    note.id = control.id + '-hint';
    control.setAttribute('aria-describedby', note.id);
    node.append(note);
  }
  return node;
}

function textBox(value, onInput, { rows = 0, mono = false, placeholder = '' } = {}) {
  const box = el(rows ? 'textarea' : 'input', mono ? 'mono' : '');
  if (rows) box.rows = rows;
  else box.type = 'text';
  box.autocomplete = 'off';
  box.placeholder = placeholder;
  box.spellcheck = Boolean(rows) && !mono;
  box.value = value;
  box.addEventListener('input', () => onInput(box.value));
  return box;
}

function choice(options, value, onChange) {
  const box = el('select');
  for (const [id, label] of options) {
    const option = el('option', '', label);
    option.value = id;
    box.append(option);
  }
  box.value = value;
  box.addEventListener('change', () => onChange(box.value));
  return box;
}

/** Writes text where the cursor is, as if it was typed. */
function insertAt(box, text) {
  box.focus();
  box.setRangeText(text, box.selectionStart, box.selectionEnd, 'end');
  box.dispatchEvent(new Event('input', { bubbles: true }));
}

/**
 * A form that saves. `read` gives the saved values, or null once they are gone.
 * @param {object} options
 * @param {string} options.key
 * @param {() => object | null} options.read
 * @param {(values: object, draw: () => void) => Node[]} options.fields `draw` shows them again after a change of shape.
 * @param {(values: object, before: object) => Promise<{ ok: boolean, changed?: boolean, text?: string }>} options.save
 * @param {() => void} options.onInput
 * @param {string} options.saveLabel
 * @param {boolean} [options.isNew]
 * @param {Node[]} [options.more] Further buttons.
 */
function makeForm({ key, read, fields, save, onInput, saveLabel, isNew = false, more = [] }) {
  const node = el('form', 'edit');
  const body = el('div', 'edit');
  const error = el('p', 'error');
  error.setAttribute('role', 'alert');
  const warning = el('div', 'problem');
  warning.setAttribute('role', 'alert');
  warning.hidden = true;
  const actions = el('div', 'actions');
  const submit = el('button', 'btn sand', saveLabel);
  submit.type = 'submit';
  const discard = button('btn', 'Discard', () => { drafts.delete(key); reset(); submit.focus(); onInput(); });
  actions.append(submit, discard);
  node.append(warning, body, error, actions);
  if (more.length) {
    const row = el('div', 'actions edit-more');
    row.append(...more);
    node.append(row);
  }
  let shown = '';
  let values = null;
  let busy = false;

  function reset() {
    const saved = read();
    if (!saved) return;
    const draft = drafts.get(key);
    shown = JSON.stringify(saved);
    values = draft ? draft.values : saved;
    error.textContent = '';
    warning.hidden = true;
    draw();
  }
  function draw() {
    const nameOf = (control) => (control && control.labels && control.labels.length ? control.labels[0].textContent : '');
    const focused = body.contains(document.activeElement) ? nameOf(document.activeElement) : '';
    body.replaceChildren(...fields(values, () => { note(); draw(); }));
    // The control that was used is a new one now; the keyboard stays on it.
    const again = focused && [...body.querySelectorAll('input, select, textarea')].find((control) => nameOf(control) === focused);
    if (again) again.focus();
    paint();
  }
  function paint() {
    const dirty = drafts.has(key);
    submit.disabled = !dirty && !isNew;
    discard.hidden = !dirty || isNew;
  }
  /** Keep what was typed, unless it is again what is saved. */
  function note() {
    if (JSON.stringify(values) === shown) drafts.delete(key);
    else drafts.set(key, { base: (drafts.get(key) || {}).base || shown, values: values });
    paint();
    onInput();
  }
  function warn() {
    warning.replaceChildren(
      el('p', '', 'This was changed in another place while you were typing. Your text is still here. Saving it replaces the other change.'),
      button('btn', 'Use the other one', () => { drafts.delete(key); reset(); onInput(); }),
    );
    warning.hidden = false;
  }
  /** Whether the saved values are still those the text was based on; if not, says so once. */
  function isCurrent() {
    const draft = drafts.get(key);
    const saved = JSON.stringify(read());
    if (!draft || draft.base === saved) return true;
    draft.base = shown = saved;
    warn();
    return false;
  }

  body.addEventListener('input', note);
  // Lists and tick boxes store their value only now.
  body.addEventListener('change', note);
  node.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (busy || !isCurrent()) return;
    busy = true;
    submit.setAttribute('aria-disabled', 'true');
    error.textContent = '';
    const sent = JSON.stringify(values);
    const before = JSON.parse(shown);
    let result = await save(values, before);
    // Another part of the same file changed: this one can still go in.
    if (!result.ok && result.changed && isCurrent()) result = await save(values, before);
    busy = false;
    submit.removeAttribute('aria-disabled');
    if (!result.ok) {
      if (!warning.hidden && result.changed) return;
      error.textContent = result.text;
      return;
    }
    // What was typed in the meantime is not saved yet.
    if (JSON.stringify(values) === sent) drafts.delete(key);
    else if (read()) drafts.get(key).base = JSON.stringify(read());
    warning.hidden = true;
    sync();
    onInput();
  });

  /** Show what is saved now, unless something else was typed here. */
  function sync() {
    const saved = read();
    if (!saved || busy) return;
    if (drafts.has(key)) { if (warning.hidden) isCurrent(); } else if (JSON.stringify(saved) !== shown || JSON.stringify(values) !== shown) reset();
    paint();
  }
  reset();
  return { key: key, node: node, sync: sync, fail: (text) => { error.textContent = ''; error.textContent = text; } };
}

// ---------- steps ----------
function stepValues(step, before) {
  const flow = step.kind === 'workflow';
  return {
    id: step.id,
    agent: step.agent,
    work: step.name ? step.kind + ' ' + step.name : step.kind,
    beside: Boolean(step.beside),
    mayAsk: Boolean(step.mayAsk),
    review: Boolean(step.review),
    backTo: step.backTo || '',
    tries: String(step.tries || 1),
    text: flow ? '' : step.input,
    json: flow ? JSON.stringify(step.input, null, 2) : '{}',
    after: before,
    files: step.files,
    stage: step.stage || '',
    icon: step.icon || '',
    summary: step.summary || '',
  };
}

const ASK_LABELS = { check: 'What to check', approve: 'What you want to see before you say yes', ask: 'What to ask', skill: 'The task', workflow: 'Input of the workflow, as JSON' };
const REVIEW_HINT = 'Work that does not pass is done again with notes, at most twice. Each review is one more paid call to Claude.';
let moreOpen = false;

/**
 * The form of a step, or of a new one.
 * @param {object} options
 * @param {string} options.pipeline
 * @param {string} options.id A step id or `NEW_STEP`.
 * @param {string | null} options.after For a new step: the one before it; null for the start.
 * @param {() => object} options.project
 * @param {(tail: string, body: object, done?: () => void) => Promise<object>} options.change Saves a change of this pipeline.
 * @param {(id: string) => void} options.pick
 * @param {(agent: string) => void} options.editAgent An empty name for a new one.
 * @param {() => void} options.onInput
 */
export function stepForm({ pipeline, id, after, project, change, pick, editAgent, onInput }) {
  const isNew = id === NEW_STEP;
  const key = stepKey(pipeline, id);
  const steps = () => (project().pipelines.find((item) => item.name === pipeline) || { steps: [] }).steps;
  const inputs = () => Object.keys((project().pipelines.find((item) => item.name === pipeline) || { input: {} }).input);

  function read() {
    const list = steps();
    if (isNew) {
      const agents = project().agents;
      const known = list.find((item) => item.id === after) || list[0];
      return stepValues({ id: '', agent: (known && known.agent) || (agents[0] || { name: '' }).name, kind: 'ask', input: '', files: [] }, after);
    }
    const at = list.findIndex((item) => item.id === id);
    return at < 0 ? null : stepValues(list[at], at ? list[at - 1].id : null);
  }

  function fields(values, draw) {
    const agent = project().agents.find((item) => item.name === values.agent);
    const set = (name) => (value) => { values[name] = value; };
    const others = steps().filter((item) => item.id !== id);
    const place = others.findIndex((item) => item.id === values.after);
    // Steps that run at the same time have no output for each other.
    let end = place + 1;
    if (values.beside) while (end > 0 && others[end - 1].beside) end -= 1;
    const earlier = others.slice(0, values.beside ? Math.max(0, end - 1) : end).map((item) => item.id);

    const name = textBox(values.id, set('id'), { placeholder: 'script' });
    name.addEventListener('change', () => { name.value = values.id = slug(values.id); onInput(); });
    const who = choice(project().agents.map((item) => [item.name, item.name]), values.agent, (value) => {
      values.agent = value;
      if (/ /.test(values.work)) values.work = 'ask';
      draw();
    });
    const whoField = field('Agent', who);
    const whoActions = el('div', 'actions');
    if (agent) whoActions.append(button('more', 'Edit this agent', () => editAgent(values.agent)));
    whoActions.append(button('more', 'New agent', () => editAgent('')));
    whoField.append(whoActions);
    const kind = values.work.split(' ')[0];
    const nodes = [field('Name', name)];
    const works = [['ask', 'Answers what you ask'], ['check', 'Checks the work of others'], ['approve', 'Waits for your yes']];
    for (const item of agent ? agent.skills : []) works.push(['skill ' + item.name, 'Uses the skill ' + item.name]);
    for (const item of agent ? agent.workflows : []) works.push(['workflow ' + item.name, 'Runs the workflow ' + item.name]);
    nodes.push(field('What it does', choice(works, values.work, (value) => { values.work = value; draw(); })));
    if (kind !== 'approve') nodes.push(whoField);
    const box = kind === 'workflow'
      ? textBox(values.json, set('json'), { rows: 5, mono: true })
      : textBox(values.text, set('text'), { rows: 6 });
    const work = field(ASK_LABELS[kind], box);
    const chips = el('div', 'chips');
    chips.setAttribute('role', 'group');
    chips.setAttribute('aria-label', 'Insert');
    const chip = (label, ref) => button('chip', label, () => insertAt(box, '{{' + ref + '}}'));
    chips.append(...inputs().map((item) => chip('Input: ' + item, 'input.' + item)), ...earlier.map((item) => chip('From ' + item, 'steps.' + item + '.output')));
    if (chips.children.length) work.append(el('p', 'hint', kind === 'workflow' ? 'Insert, between quotes:' : 'Insert:'), chips);
    nodes.push(work);

    const tick = (key, text, hint) => {
      const label = el('label', 'check');
      const box = el('input');
      box.type = 'checkbox';
      box.checked = values[key];
      box.addEventListener('change', () => { values[key] = box.checked; draw(); });
      label.append(box, el('span', '', text));
      const node = el('div', 'field');
      node.append(label);
      if (hint) {
        const note = el('p', 'hint', hint);
        note.id = 'edit-' + (nextId += 1) + '-hint';
        box.setAttribute('aria-describedby', note.id);
        node.append(note);
      }
      return node;
    };
    if (kind === 'ask') nodes.push(tick('mayAsk', 'May ask me when something is missing'));
    if (kind === 'ask' || kind === 'skill') nodes.push(tick('review', 'A reviewer checks the work', REVIEW_HINT));
    if (kind === 'check' || kind === 'approve') {
      const fixers = others.slice(0, place + 1).filter((item) => item.kind === 'ask' || item.kind === 'skill').map((item) => item.id);
      if (values.backTo && !fixers.includes(values.backTo)) fixers.push(values.backTo);
      nodes.push(field(kind === 'check' ? 'If it does not pass' : 'If you say no', choice([['', 'Stop the run'], ...fixers.map((item) => [item, 'Send it back to ' + item])], values.backTo, (value) => { values.backTo = value; draw(); })));
      if (kind === 'check' && values.backTo) nodes.push(field('How often it may send back', choice([['1', 'Once'], ['2', 'Twice'], ['3', '3 times']], values.tries, set('tries'))));
    }

    nodes.push(field('Comes after', choice([['', 'The input'], ...others.map((item) => [item.id, item.id])], values.after || '', (value) => {
      values.after = value || null;
      draw();
    })));

    if (values.after && others[place]) nodes.push(tick('beside', 'Runs at the same time as ' + others[place].id));
    const more = el('details', 'more-fields');
    more.open = moreOpen;
    more.addEventListener('toggle', () => { moreOpen = more.open; });
    const inside = el('div', 'edit');
    inside.append(
      field('Words on the card', textBox(values.summary, set('summary'), { placeholder: values.agent })),
      field('Starts the stage', textBox(values.stage, set('stage')), 'A title for this step and those after it. Leave it empty to stay in the same stage.'),
      field('Icon', choice([['', 'The usual one'], ...STEP_ICONS.map((item) => [item, item])], values.icon, set('icon'))),
    );
    if (earlier.length && kind !== 'approve') {
      const set = el('fieldset', 'field');
      set.append(el('legend', '', 'Gets the files of'), ...earlier.map((item) => {
        const label = el('label', 'check');
        const tick = el('input');
        tick.type = 'checkbox';
        tick.checked = values.files.includes(item);
        tick.addEventListener('change', () => { values.files = earlier.filter((other) => (other === item ? tick.checked : values.files.includes(other))); });
        label.append(tick, el('span', '', item));
        return label;
      }));
      inside.append(set);
    }
    more.append(el('summary', '', 'More'), inside);
    nodes.push(more);
    return nodes;
  }

  async function save(values) {
    const [kind, name] = values.work.split(' ');
    let input = values.text;
    if (!slug(values.id)) return { ok: false, text: 'Give the step a name first.' };
    if (kind === 'workflow') {
      try { input = JSON.parse(values.json); } catch (err) { return { ok: false, text: 'The input is not valid JSON yet. Keep every quote, comma and bracket.' }; }
    } else if (!input.trim()) return { ok: false, text: kind === 'approve' ? 'Choose what you want to see first, such as the output of a step.' : 'Write what the agent should do first.' };
    values.id = slug(values.id);
    const step = { id: values.id, agent: values.agent, kind: kind, name: name || null, input: input, files: values.files, beside: values.beside && values.after !== null, mayAsk: values.mayAsk, review: values.review, backTo: values.backTo, tries: Number(values.tries), stage: values.beside ? '' : values.stage.trim(), icon: values.icon, summary: values.summary.trim() };
    return change({ type: 'step', id: isNew ? null : id, after: values.after, step: step }, () => {
      if (values.id !== id) { drafts.delete(key); pick(values.id); }
    });
  }

  const more = isNew ? [] : [
    button('btn', 'Duplicate', async () => {
      const known = new Set(steps().map((item) => item.id));
      const result = await change({ type: 'copy-step', id: id });
      if (!result.ok) { form.fail(result.text); return; }
      const made = steps().find((item) => !known.has(item.id));
      if (made) pick(made.id);
    }),
    button('btn', 'Delete', async () => {
      const users = steps().filter((item) => usedBy(item).includes(id) || item.backTo === id).map((item) => item.id);
      const list = project().pipelines.find((item) => item.name === pipeline);
      if (list.steps.length === 1) { form.fail('A pipeline needs at least one step. Add another one first, or delete the pipeline in its settings.'); return; }
      const isLast = list.steps[list.steps.length - 1].id === id;
      if (!isLast && usedBy({ input: list.output }).includes(id)) users.push('the result');
      if (users.length) { form.fail('This step is still used by ' + users.join(' and ') + '. Change that first.'); return; }
      const result = await change({ type: 'remove-step', id: id });
      if (!result.ok) { form.fail(result.text); return; }
      drafts.delete(key);
      pick('');
    }),
  ];
  const form = makeForm({ key: key, read: read, fields: fields, save: save, onInput: onInput, saveLabel: isNew ? 'Add step' : 'Save', isNew: isNew, more: more });
  return form;
}

// ---------- settings of a pipeline ----------
/**
 * @param {object} options
 * @param {string} options.pipeline
 * @param {() => object} options.project
 * @param {(change: object) => Promise<object>} options.change
 * @param {() => Promise<object>} options.copy
 * @param {() => Promise<object>} options.remove
 * @param {() => void} options.onInput
 */
export function settingsForm({ pipeline, project, change, copy, remove, onInput }) {
  const key = stepKey(pipeline, SETTINGS);
  function read() {
    const found = project().pipelines.find((item) => item.name === pipeline);
    if (!found) return null;
    const usual = '{{steps.' + found.steps[found.steps.length - 1].id + '.output}}';
    return {
      description: found.description,
      input: Object.entries(found.input).map(([name, label]) => ({ was: name, name: name, label: label })),
      output: found.output === usual ? '' : found.output,
    };
  }
  function fields(values, draw) {
    const list = el('fieldset', 'field');
    list.append(el('legend', '', 'What it asks for before a run'));
    values.input.forEach((item, i) => {
      const row = el('div', 'row-fields');
      const name = textBox(item.name, (value) => { item.name = value; }, { placeholder: 'topic' });
      name.setAttribute('aria-label', 'Name of input ' + (i + 1));
      name.addEventListener('change', () => { item.name = name.value = name.value.trim().replace(/[^A-Za-z0-9_-]+/g, '-'); onInput(); });
      const label = textBox(item.label, (value) => { item.label = value; }, { placeholder: 'What it is about' });
      label.setAttribute('aria-label', 'Question of input ' + (i + 1));
      const gone = button('close', null, () => { values.input.splice(i, 1); draw(); });
      gone.append(icon('x'));
      gone.setAttribute('aria-label', 'Remove input ' + (item.name || i + 1));
      row.append(name, label, gone);
      list.append(row);
    });
    list.append(button('more', 'Add an input', () => { values.input.push({ name: '', label: '' }); draw(); }), el('p', 'hint', 'Left the short name that steps use, right the question on the page.'));
    const result = textBox(values.output, (value) => { values.output = value; }, { rows: 2, placeholder: 'The output of the last step' });
    const resultField = field('Result', result, 'Leave it empty to get the output of the last step.');
    const chips = el('div', 'chips');
    for (const step of project().pipelines.find((item) => item.name === pipeline).steps) {
      chips.append(button('chip', 'From ' + step.id, () => insertAt(result, '{{steps.' + step.id + '.output}}')));
    }
    resultField.append(chips);
    return [field('What it does', textBox(values.description, (value) => { values.description = value; }, { rows: 2 })), list, resultField];
  }
  async function save(values, before) {
    if (values.input.some((item) => !item.name.trim())) return { ok: false, text: 'Give every input a short name.' };
    return change({
      type: 'info',
      description: values.description.trim(),
      input: values.input.map((item) => ({ ...item, name: item.name.trim(), label: item.label.trim() || item.name.trim() })),
      // An unchanged result is left as it stands in the file.
      ...(values.output === before.output ? {} : { output: values.output.trim() }),
    });
  }
  const act = (run) => async () => {
    const result = await run();
    if (!result.ok) form.fail(result.text);
  };
  const form = makeForm({
    key: key, read: read, fields: fields, save: save, onInput: onInput, saveLabel: 'Save',
    more: [button('btn', 'Duplicate pipeline', act(copy)), button('btn', 'Delete pipeline', act(async () => {
      const result = await remove();
      if (result.ok) for (const other of [...drafts.keys()]) if (other.startsWith(stepKey(pipeline, ''))) drafts.delete(other);
      return result;
    }))],
  });
  return form;
}

// ---------- agents and skills ----------
/**
 * @param {object} options
 * @param {string} options.agent Empty for a new one.
 * @param {string} options.skill Empty for the text of the agent itself.
 * @param {() => object} options.project
 * @param {(url: string, body: object, done?: () => void) => Promise<object>} options.send
 * @param {(agent: string, skill: string) => void} options.open
 * @param {() => void} options.back
 * @param {() => void} options.onInput
 */
export function agentForm({ agent, skill, project, send, open, back, onInput }) {
  const isNew = !agent;
  const key = 'agent ' + agent + ' ' + skill;
  const find = () => {
    const found = project().agents.find((item) => item.name === agent);
    return found && skill ? found.skills.find((item) => item.name === skill) : found;
  };
  const read = () => {
    if (isNew) return { name: '', text: '# Who you are\n', web: false };
    const found = find();
    if (!found) return null;
    return skill ? { text: found.about } : { text: found.about, web: found.web };
  };
  function fields(values) {
    const nodes = [];
    if (isNew) {
      const name = textBox(values.name, (value) => { values.name = value; }, { placeholder: 'editor' });
      name.addEventListener('change', () => { name.value = values.name = slug(values.name); onInput(); });
      nodes.push(field('Name', name));
    }
    nodes.push(field(skill ? 'What the skill says' : 'Who the agent is and how it works', textBox(values.text, (value) => { values.text = value; }, { rows: 14 })));
    if (!skill) nodes.push(webSwitch(values.web, (on) => { values.web = on; }));
    const users = isNew ? [] : project().pipelines.flatMap((item) => {
      const used = item.steps.filter((step) => step.agent === agent && (!skill || step.name === skill)).map((step) => step.id);
      return used.length ? [item.name + ' (' + used.join(', ') + ')'] : [];
    });
    if (users.length) nodes.push(el('p', 'hint', 'A change counts for every step that uses it: ' + users.join(', ') + '.'));
    const found = !skill && find();
    if (found && found.skills.length) {
      const list = el('div', 'field');
      const row = el('div', 'chips');
      row.append(...found.skills.map((item) => button('chip', 'Edit ' + item.name, () => open(agent, item.name))));
      list.append(el('p', 'field-title', 'Skills'), row);
      nodes.push(list);
    }
    return nodes;
  }
  async function save(values) {
    if (!isNew) {
      const url = '/api/agents/' + encodeURIComponent(agent) + (skill ? '/skills/' + encodeURIComponent(skill) : '') + '/text';
      return send(url, { version: find().version, text: values.text, web: values.web });
    }
    const name = slug(values.name);
    if (!name) return { ok: false, text: 'Give the agent a name first.' };
    return send('/api/agents', { name: name, text: values.text, web: values.web }, () => { drafts.delete(key); open(name, ''); });
  }
  return makeForm({ key: key, read: read, fields: fields, save: save, onInput: onInput, saveLabel: isNew ? 'Add agent' : 'Save', isNew: isNew, more: [button('btn', 'Back', back)] });
}

/** Off for every agent until a person turns it on. */
function webSwitch(on, change) {
  const label = el('label', 'check');
  const box = el('input');
  box.type = 'checkbox';
  box.checked = on;
  box.addEventListener('change', () => change(box.checked));
  label.append(box, el('span', '', 'May search the web and open pages'));
  const node = el('div', 'field');
  node.append(label);
  return node;
}

// ---------- drafts ----------
const KIND_WORDS = { ask: 'answers', check: 'checks', approve: 'You say yes or no' };

/**
 * A draft to read before it is saved.
 * @param {object} options
 * @param {object} options.draft Its name and web switches are changed in place.
 * @param {() => void} options.onInput
 * @param {() => Promise<string>} options.save Gives what went wrong, or nothing.
 * @param {(notes: string) => Promise<string>} options.again
 * @param {() => void} options.discard
 */
export function draftForm({ draft, onInput, save, again, discard }) {
  const node = el('form', 'edit');
  const error = el('p', 'error');
  error.setAttribute('role', 'alert');
  const section = (title, ...nodes) => {
    const part = el('div', 'part');
    part.append(el('h4', '', title), ...nodes);
    return part;
  };
  const name = textBox(draft.name, (value) => { draft.name = value; onInput(); });
  name.addEventListener('change', () => { name.value = draft.name = slug(draft.name); onInput(); });

  const agents = draft.agents.map((agent) => section(
    'New agent: ' + agent.name,
    el('div', 'text', agent.about),
    webSwitch(Boolean(agent.web), (on) => { agent.web = on; onInput(); }),
  ));
  const own = new Set(draft.agents.map((agent) => agent.name));
  const reused = [...new Set(draft.steps.map((step) => step.agent).filter((item) => item && !own.has(item)))];

  const steps = draft.steps.map((step, i) => {
    const extras = [];
    if (step.beside) extras.push('Runs at the same time as the step before it.');
    if (step.mayAsk) extras.push('May ask you for what is missing.');
    if (step.review) extras.push('A reviewer checks the work.');
    if (step.backTo) extras.push('Sends work back to ' + step.backTo + '.');
    const who = step.kind === 'approve' ? KIND_WORDS.approve : step.agent + ' ' + KIND_WORDS[step.kind];
    const part = section((i + 1) + '. ' + step.id, el('p', 'hint', [who + '.', ...extras].join(' ')), el('div', 'text', step.text));
    part.dataset.step = step.id;
    return part;
  });

  const notes = el('textarea');
  notes.rows = 2;
  const act = (node, work) => async () => {
    if (node.getAttribute('aria-disabled') === 'true') return;
    node.setAttribute('aria-disabled', 'true');
    error.textContent = '';
    const problem = await work();
    node.removeAttribute('aria-disabled');
    if (problem) error.textContent = problem;
  };
  const submit = el('button', 'btn sand', 'Save pipeline');
  submit.type = 'submit';
  const redo = button('btn', 'Draft again', () => {
    if (!notes.value.trim()) { error.textContent = 'Write what should be different first.'; notes.focus(); return; }
    act(redo, () => again(notes.value.trim()))();
  });
  node.addEventListener('submit', (ev) => { ev.preventDefault(); act(submit, save)(); });
  const actions = el('div', 'actions');
  actions.append(submit, button('btn', 'Discard', discard));
  const more = field('What should be different?', notes, 'Claude writes a new draft, which uses your account again.');
  const moreActions = el('div', 'actions');
  moreActions.append(redo);
  const top = el('p', 'hint', 'Nothing is saved yet. Saving runs nothing, and you can change every step afterwards.');
  node.append(top, field('Name', name), error, actions);
  if (draft.input.length) node.append(section('It asks you for', el('p', 'text', draft.input.map((item) => item.label || item.name).join(', '))));
  if (reused.length) node.append(section('Your agents it uses', el('p', 'text', reused.join(', '))));
  node.append(...agents, ...steps, more, moreActions);
  return {
    node: node,
    sync() {},
    reveal(id) {
      const part = steps.find((item) => item.dataset.step === id);
      if (part) part.scrollIntoView({ block: 'start' });
    },
  };
}
