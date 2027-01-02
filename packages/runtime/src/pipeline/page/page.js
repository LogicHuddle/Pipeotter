import { createCanvas } from './canvas.js';
import { button, el, icon, makeText, place, setStatus, setText, svg } from './dom.js';
import { AGENT, agentForm, countDrafts, DRAFT, draftForm, hasDraft, NEW_STEP, SETTINGS, settingsForm, slug, stepForm, stepKey } from './edit.js';
import { INPUT, RESULT } from './layout.js';
import { allowedWords, asText, bytes, clock, describeActivity, describeEvents, doerModel, duration, money, roles, rounds, scheduleWords, shortModel, shownRuns, startedWords, stepAtWork, stepNews, stepStatus, whoWorks, WORDS } from './text.js';

const RECENT = 50;
const LONG_TEXT = 6000;
const LONG_EVENT = 300;
const CARD_TEXT = 160;
/** How long a new question ignores clicks, which may be meant for the one before it. */
const SETTLE_MS = 400;
/** How long a button that started something stays locked. */
const STARTED_MS = 1000;
/** How often to look whether the next run is now "today" and no longer "tomorrow". */
const DAY_CHECK_MS = 60_000;
const PREVIEWS = [
  ['img', /\.(png|jpe?g|gif|webp)$/i],
  ['video', /\.(mp4|webm)$/i],
  ['audio', /\.(mp3|wav|m4a)$/i],
];
/** The icon of a step that names none. */
const KIND_ICONS = { ask: 'chat', skill: 'book', workflow: 'list', check: 'shield', approve: 'tap' };

const $ = (id) => document.getElementById(id);
/** Whether the details have a place of their own and cover nothing. */
const wide = matchMedia('(min-width: 1181px)');

// ---------- state ----------
/** What `/api/project` gave; null until then. */
let project = null;
/** Counts the states of the project, to tell whether one overtook a request. */
let projectCount = 0;
/** Every known run by id, each in its newest known state. */
const runs = new Map();
/** Counts live messages, to tell whether one overtook a request. */
let pulseCount = 0;
/** The count at the newest live message of each run. */
const pulsed = new Map();
/** What is shown: a run, or a pipeline that is ready to run. Replaced on every switch. */
let view = newView('', '');
/** Events of the shown run by agent run id, in order and without doubles. */
let events = new Map();
/** Unsent text by where it was typed, so that looking elsewhere does not lose it. */
const drafts = new Map();
const answers = new Map();
/** Ids of the questions that were answered here. */
const answered = new Set();
let offline = false;
/** The part of a step that is shown. */
let tab = 'output';

/** A pipeline that is not saved yet, as the server gave it, and the job it was made for. */
let draft = null;
let draftCount = 0;

const canvas = createCanvas({ view: $('view'), sizer: $('sizer'), world: $('steps'), onPick: (id) => pick(id), onLayout: () => schedule() });

/** A new run starts at its input, so that is open as long as it covers nothing. */
function newView(pipeline, runId) {
  return { pipeline: pipeline, runId: runId, picked: runId || !wide.matches ? '' : pipeline === DRAFT ? DRAFT : INPUT, missing: false, after: null, agent: '', skill: '', from: '' };
}

// ---------- helpers ----------
function pause(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

/** Whether this is the second click of a double click. */
function isRepeat(ev) { return ev.detail > 1; }

/** Hide or remove a part; focus inside it goes to the title instead of getting lost. */
function without(node, act) {
  const focused = node.contains(document.activeElement);
  act();
  if (focused) $('title').focus({ preventScroll: true });
}

function logo() {
  return svg('svg', { width: 32, height: 32, viewBox: '0 0 30 30', 'aria-hidden': 'true', focusable: 'false' },
    svg('circle', { cx: 15, cy: 15, r: 15, fill: '#F7931E' }),
    svg('circle', { cx: 12, cy: 15, r: 5.5, fill: 'none', stroke: '#0b0b0a', 'stroke-width': 2.6 }),
    svg('line', { x1: 17.5, y1: 8, x2: 17.5, y2: 21, stroke: '#0b0b0a', 'stroke-width': 2.6, 'stroke-linecap': 'round' }),
    svg('circle', { cx: 22.5, cy: 20, r: 1.8, fill: '#0b0b0a' }));
}

/** The draft in the form of a pipeline, to draw it. */
function draftPipeline() {
  return {
    name: draft.values.name,
    description: draft.values.description,
    input: Object.fromEntries(draft.values.input.map((item) => [item.name, item.label])),
    steps: draft.values.steps.map((step) => ({ ...step, agent: step.agent || '', name: null, input: step.text, files: [] })),
    output: '',
  };
}

function findAgent(name) { return project ? project.agents.find((item) => item.name === name) : undefined; }
function findPipeline(name) {
  if (name === DRAFT) return draft ? draftPipeline() : undefined;
  return project ? project.pipelines.find((item) => item.name === name) : undefined;
}
function runPath(id, tail) { return '/api/pipeline-runs/' + encodeURIComponent(id) + (tail || ''); }
function stepPath(runId, stepId, tail) { return runPath(runId, '/steps/' + encodeURIComponent(stepId) + tail); }
function isOver(run) { return run.status === 'done' || run.status === 'failed' || run.status === 'stopped'; }

function stepTime(run, step) {
  if (!step.startedAt) return 0;
  const end = step.finishedAt || (isOver(run) ? run.updatedAt : '');
  return Math.max(0, (end ? Date.parse(end) : Date.now()) - Date.parse(step.startedAt));
}

/** Whether to show a cost. A new try that is in line has no time yet, but its earlier ones were paid for. */
function hasCost(step) { return Boolean(step.startedAt) || step.usage.costUsd > 0; }

// ---------- requests ----------
/** Never rejects; status 0 means that nobody answered. */
async function request(url, options) {
  try {
    const res = await fetch(url, options);
    let data = null;
    try { data = await res.json(); } catch (err) { /* not JSON */ }
    return { ok: res.ok && data !== null, status: res.status, data: data };
  } catch (err) {
    return { ok: false, status: 0, data: null };
  }
}
function post(url, body, signal) {
  return request(url, {
    signal: signal,
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function explain(result) {
  const code = (result.data && result.data.error) || '';
  const message = (result.data && result.data.message) || '';
  if (result.status === 0) return 'Pipeotter is not answering. Check that it is still running, then try again.';
  if (result.status === 503) return 'Pipeotter is still starting. Try again in a moment.';
  if (code === 'not_waiting') return 'This has already been answered.';
  if (code === 'stale_question') return 'This question has changed. Please check the new one.';
  if (code === 'not_failed') return 'This run has already been started again.';
  if (code === 'run_busy') return 'The run is still going on. Stop it first.';
  if (code === 'not_running') return 'The run has already ended.';
  if (code === 'nothing_changed') return 'Every step is up to date.';
  if (code === 'unknown_version') return 'This version is no longer there.';
  if (code === 'needs_earlier') return 'This cannot run yet: ' + message + '.';
  if (code === 'invalid_input') return 'The pipeline now asks for something this run does not have (' + message + '). Start a new run instead.';
  if (code === 'draft_busy') return 'Claude is already writing another draft.';
  if (code === 'draft_failed') return message.replace(/[.\s]*$/, '.');
  if (code === 'no_schedule') return 'This pipeline no longer has a schedule.';
  if (code === 'unknown_run') return 'This run could not be found.';
  if (code === 'unknown_pipeline') return 'This pipeline is no longer in the project.';
  if (result.status === 413 || message === 'body too large') return 'That text is too long to send.';
  if (result.status === 400) return 'This was not accepted: ' + message + '.';
  return 'Something went wrong. Try again, or look at the terminal where Pipeotter runs.';
}

function notify(text) {
  // Emptied first, so that the same message is announced again.
  $('notice-text').textContent = '';
  $('notice-text').textContent = text;
  $('notice').hidden = !text;
}

/**
 * Run an action of a button once at a time. The button keeps its focus, which
 * `disabled` would take away.
 */
async function once(node, action) {
  if (node.getAttribute('aria-disabled') === 'true') return;
  node.setAttribute('aria-disabled', 'true');
  notify('');
  try { await action(); } finally { node.removeAttribute('aria-disabled'); }
}

// ---------- taking in state ----------
/**
 * Keep a run unless a newer state of it is known. Requests and live messages
 * can overtake each other, and two saves can have the same time.
 * @param since For a response: the pulse count when the request was made.
 */
function takeRun(run, since) {
  const known = runs.get(run.id);
  if (known && run.updatedAt < known.updatedAt) return;
  if (known && since !== undefined && run.updatedAt === known.updatedAt && (pulsed.get(run.id) || 0) > since) return;
  runs.set(run.id, run);
  if (run.id === view.runId) {
    view.pipeline = run.pipeline;
    view.missing = false;
    if (known) announce(known, run);
  }
}

function takeEvents(list) {
  for (const event of list) {
    if (!event || typeof event.runId !== 'string' || typeof event.seq !== 'number') continue;
    if (!events.has(event.runId)) events.set(event.runId, []);
    const kept = events.get(event.runId);
    let at = kept.length;
    while (at > 0 && kept[at - 1].seq > event.seq) at -= 1;
    if (at === 0 || kept[at - 1].seq !== event.seq) kept.splice(at, 0, event);
  }
}

async function loadProject() {
  const count = (projectCount += 1);
  const result = await request('/api/project');
  if (count !== projectCount) return;
  if (!result.ok) return failed(result);
  project = result.data;
  if (!view.pipeline && !view.runId && project.pipelines.length) view.pipeline = project.pipelines[0].name;
  schedule();
}

async function loadRuns() {
  const since = pulseCount;
  const result = await request('/api/pipeline-runs?limit=' + RECENT);
  if (!result.ok) return failed(result);
  for (const run of result.data) takeRun(run, since);
  schedule();
}

async function loadRun(id) {
  const since = pulseCount;
  const result = await request(runPath(id));
  if (result.ok) takeRun(result.data, since);
  else if (result.status === 404) { if (view.runId === id) view.missing = true; }
  else failed(result);
  schedule();
}

/** When nobody answers, the line about the lost connection already says so. */
function failed(result) {
  if (result.status !== 0 && result.status !== 503) notify(explain(result));
}

// ---------- live connection ----------
function connect() {
  const source = new EventSource('/api/pulse');
  source.addEventListener('open', () => {
    offline = false;
    // Nothing is replayed, so everything shown is read again, now that no change can be missed.
    loadProject();
    loadRuns();
    if (view.runId) loadRun(view.runId);
    if (panel) { loadEvents(panel); loadFiles(panel); }
    schedule();
  });
  source.addEventListener('pulse', (message) => {
    let data = null;
    try { data = JSON.parse(message.data); } catch (err) { return; }
    if (data.type === 'pipeline') {
      pulseCount += 1;
      pulsed.set(data.runId, pulseCount);
      takeRun(data.run);
    } else if (data.type === 'project') {
      loadProject();
    } else if (data.type === 'step' && data.runId === view.runId) {
      takeEvents([data.event]);
      if (panel && panel.stepId === data.stepId && /^(tool_result|build)$/.test(data.event.type)) loadFilesSoon(panel);
    }
    schedule();
  });
  source.addEventListener('error', () => {
    offline = true;
    schedule();
    // The browser retries by itself, but not after an error status, which a starting server gives.
    if (source.readyState === EventSource.CLOSED) setTimeout(connect, 2000);
  });
}

// ---------- which view ----------
function readHash() {
  if (location.hash === '#draft' && draft) return { pipeline: DRAFT };
  const match = /^#(run|pipeline)=(.+)$/.exec(location.hash);
  if (!match) return {};
  try { return { [match[1]]: decodeURIComponent(match[2]) }; } catch (err) { return {}; }
}

function show(next) {
  view = next;
  tab = 'output';
  canvas.reset();
  $('insp-body').scrollTop = 0;
  events = new Map();
  if (view.runId) loadRun(view.runId);
  notify('');
  draw();
}

function route() {
  const { run, pipeline } = readHash();
  if (run) {
    if (run !== view.runId) show(newView((runs.get(run) || {}).pipeline || '', run));
  } else {
    const name = pipeline || (project && project.pipelines.length ? project.pipelines[0].name : '');
    if (view.runId || name !== view.pipeline) show(newView(name, ''));
  }
}

function go(hash) {
  if ($('side').classList.contains('open')) {
    toggleSide(false);
    $('title').focus({ preventScroll: true });
  }
  location.hash = hash;
  route();
}

function toggleSide(open) {
  $('side').classList.toggle('open', open);
  $('side-toggle').setAttribute('aria-expanded', String(open));
}

// ---------- news for screen readers ----------
/** By what they are about, so that only the newest of each is read. */
const news = new Map();
let newsTimer = null;
function say(about, text) {
  news.set(about, text);
  if (newsTimer) return;
  // Changes that come together are read together.
  newsTimer = setTimeout(() => {
    newsTimer = null;
    $('news').textContent = [...news.values()].join('. ');
    news.clear();
  }, 400);
}
function announce(before, after) {
  for (const [id, text] of stepNews(before, after)) say(id, text);
  // No step id has a space, so the run cannot take the place of a step.
  if (before.status !== after.status && (isOver(after) || after.status === 'queued')) say('the run', 'Run: ' + WORDS[after.status]);
}

// ---------- choosing a card ----------
/** Show the details of a card, or of none. */
function pick(id) {
  if (view.picked !== id) {
    tab = 'output';
    $('insp-body').scrollTop = 0;
  }
  view.picked = id;
  draw();
  if (!id) return;
  canvas.reveal(id);
  $('insp-title').focus({ preventScroll: true });
}

function closeDetails() {
  const id = view.picked;
  view.picked = '';
  draw();
  if (!canvas.focus(id)) $('title').focus({ preventScroll: true });
}

/** Open the input, ready to type in the first box that is empty. */
function openInput() {
  pick(INPUT);
  const field = fields.find((item) => !item.box.value.trim()) || fields[0];
  if (field && !$('form').hidden) field.box.focus();
}

// ---------- drawing ----------
let drawTimer = null;
let tickTimer = null;
function schedule() {
  if (!drawTimer) drawTimer = setTimeout(draw, 30);
}

/** Brings the page in line with the state. Parts that did not change are left alone. */
function draw() {
  clearTimeout(drawTimer);
  clearTimeout(tickTimer);
  drawTimer = null;
  $('offline').hidden = !offline;
  drawBroken();
  const run = view.runId ? runs.get(view.runId) : undefined;
  const pipeline = findPipeline(view.pipeline);
  drawPipelines();
  drawRuns();

  const ready = Boolean(project && (run || (pipeline && !view.runId)));
  const empty = Boolean(project && !project.pipelines.length && !view.runId && !pipeline);
  $('content').hidden = !ready;
  $('empty').hidden = !empty;
  if (!ready) showDetails(false);
  $('loading').hidden = ready || empty;
  if (!ready) {
    let text = offline ? 'Pipeotter is not answering. Check that it is still running.' : 'Loading…';
    if (view.missing) text = 'This run could not be found. Choose another one from the list.';
    else if (project && !view.runId && !pipeline) text = 'This pipeline is not in the project. Choose another one from the list.';
    setText($('loading'), text);
    document.title = 'Pipeotter';
    return;
  }

  drawTop(run, pipeline);
  drawForm(run, pipeline);
  drawCards(run, pipeline);
  drawDetails(run, pipeline);
  // Details that close and open again within one frame are no change to an observer.
  canvas.resize();
  drawDock(run);
  // While something runs, its time goes on.
  if (run && !isOver(run) && run.status !== 'queued' && !offline) tickTimer = setTimeout(draw, 1000);
  else if (!run && pipeline.schedule) tickTimer = setTimeout(draw, DAY_CHECK_MS);
}

const pipelineItems = new Map();
function drawPipelines() {
  const list = project ? project.pipelines : [];
  const shown = shownRuns(runs.values());
  place($('pipelines'), list.map((pipeline) => {
    let item = pipelineItems.get(pipeline.name);
    if (!item) {
      item = { node: button('item', null, () => go('pipeline=' + encodeURIComponent(pipeline.name))), note: el('span', 'item-note'), dots: el('span', 'dots'), key: '' };
      item.dots.setAttribute('aria-hidden', 'true');
      item.node.append(el('span', 'item-name', pipeline.name), item.note, item.dots);
      pipelineItems.set(pipeline.name, item);
    }
    const run = shown.get(pipeline.name);
    const count = pipeline.steps.length + (pipeline.steps.length === 1 ? ' step' : ' steps');
    setText(item.note, run ? LAST_RUN[run.status] : count + ', not run yet');
    item.note.classList.toggle('need', Boolean(run && (run.status === 'waiting' || run.status === 'failed')));
    const states = run ? run.steps.map((step) => stepStatus(run, step)) : pipeline.steps.map(() => 'pending');
    if (item.key !== states.join()) {
      item.key = states.join();
      item.dots.replaceChildren(...states.map((state) => el('i', state)));
    }
    item.node.setAttribute('aria-current', String(pipeline.name === view.pipeline));
    return item.node;
  }));
  $('no-pipelines').hidden = !project || list.length > 0;
  $('open-draft').hidden = !draft || view.pipeline === DRAFT;
  if (draft) setText($('open-draft'), 'Not saved yet: ' + draft.values.name);
  place($('examples'), ((project && project.examples) || []).map((item) => {
    if (!exampleItems.has(item.name)) {
      const node = button('chip', item.name, () => openExample(item.name));
      node.title = item.description;
      exampleItems.set(item.name, node);
    }
    return exampleItems.get(item.name);
  }));
}
const exampleItems = new Map();
const LAST_RUN = { queued: 'In line', running: 'Running now', waiting: 'Waiting for you', done: 'Finished', failed: 'Needs a look', stopped: 'Stopped' };

const runItems = new Map();
function drawRuns() {
  const list = [...runs.values()].sort((a, b) => (a.createdAt < b.createdAt ? 1 : a.createdAt > b.createdAt ? -1 : 0));
  place($('runs'), list.slice(0, RECENT).map((run) => {
    let item = runItems.get(run.id);
    if (!item) {
      item = { node: button('item', null, () => go('run=' + run.id)), time: el('span'), status: el('span') };
      const row = el('span', 'item-row');
      row.append(item.time, item.status);
      item.node.append(el('span', 'item-name', run.pipeline), row);
      if (startedWords(run)) item.node.append(el('span', 'item-note', startedWords(run)));
      runItems.set(run.id, item);
    }
    setText(item.time, clock(run.createdAt));
    setStatus(item.status, run.status);
    item.node.setAttribute('aria-current', String(run.id === view.runId));
    return item.node;
  }));
  $('no-runs').hidden = !project || list.length > 0;
}

/** Whether two states of a pipeline do the same, however they look. */
function sameWork(one, other) {
  const work = (pipeline) => JSON.stringify([
    Object.keys(pipeline.input), pipeline.output,
    pipeline.steps.map((step) => [step.id, step.agent, step.kind, step.name, step.input, step.files, step.beside, step.mayAsk, step.review, step.backTo, step.tries]),
  ]);
  return work(one) === work(other);
}

function drawTop(run, pipeline) {
  const name = run ? run.pipeline : pipeline.name;
  setText($('title'), name);
  setText($('about'), (run ? run.definition : pipeline).description || '');
  $('totals').hidden = !run;
  const isDraft = view.pipeline === DRAFT;
  $('read-draft').hidden = !isDraft || Boolean(view.picked);
  $('open-input').hidden = isDraft || !pipeline || view.picked === INPUT;
  $('edit-pipeline').hidden = !run || !pipeline;
  $('stop').hidden = !run || isOver(run);
  $('outdated').hidden = !run || !pipeline || !isOver(run) || sameWork(run.definition, pipeline);
  $('add-step').hidden = $('open-settings').hidden = isDraft || Boolean(run);
  if (pipeline) for (const [id, target] of [['add-step', NEW_STEP], ['open-settings', SETTINGS]]) $(id).setAttribute('aria-pressed', String(view.picked === target));
  document.title = (run ? WORDS[run.status] + ' · ' : '') + name + ' · Pipeotter';
  drawSchedule(run ? null : pipeline.schedule);
  setText($('started-by'), run ? startedWords(run) : '');
  $('started-by').hidden = !$('started-by').textContent;
  if (!run) return;
  setStatus($('run-status'), run.status);
  setText($('total-time'), duration(run.steps.reduce((sum, step) => sum + stepTime(run, step), 0)));
  setText($('total-cost'), money(run.usage.costUsd));
}

/** When the pipeline starts by itself. The times themselves are changed in its file. */
function drawSchedule(schedule) {
  if (!schedule) { without($('schedule'), () => { $('schedule').hidden = true; }); return; }
  const words = scheduleWords(schedule, new Date());
  setText($('schedule-next'), words.next);
  setText($('schedule-skipped'), words.skipped);
  $('schedule-skipped').hidden = !words.skipped;
  setText($('schedule-pause'), schedule.paused ? 'Resume schedule' : 'Pause schedule');
  $('schedule').hidden = false;
}

$('schedule-pause').addEventListener('click', (ev) => {
  if (isRepeat(ev)) return;
  once($('schedule-pause'), async () => {
    const name = view.pipeline;
    const result = await post(pipelinePath(name, '/schedule'), { paused: !findPipeline(name).schedule.paused });
    if (!result.ok) { notify(explain(result)); await loadProject(); return; }
    projectCount += 1;
    project = result.data.project;
    draw();
    say('the schedule', scheduleWords(findPipeline(name).schedule, new Date()).next);
  });
});

// ---------- input form ----------
let formShape = '';
let formKey = '';
let fields = [];

function viewKey() { return view.runId ? 'run ' + view.runId : 'pipeline ' + view.pipeline + (view.pipeline === DRAFT ? draftCount : ''); }
function formValues() {
  return Object.fromEntries(fields.map((field) => [field.name, field.box.value]));
}

function drawForm(run, pipeline) {
  if (!pipeline) return;
  const shape = JSON.stringify([pipeline.name, pipeline.input]);
  const values = drafts.get(viewKey()) || (run ? run.input : {});
  const rebuilt = shape !== formShape;
  if (rebuilt) {
    formShape = shape;
    fields = Object.entries(pipeline.input).map(([name, description], i) => {
      const box = el('textarea');
      box.id = 'input-' + i;
      box.rows = 1;
      box.autocomplete = 'off';
      const label = el('label', '', description || name);
      label.htmlFor = box.id;
      const node = el('div', 'field');
      node.append(label, box);
      return { name: name, box: box, node: node };
    });
    $('inputs').replaceChildren(...fields.map((field) => field.node));
  }
  if (rebuilt || formKey !== viewKey()) {
    formKey = viewKey();
    for (const { name, box } of fields) {
      const value = String(values[name] == null ? '' : values[name]);
      if (box.value !== value) box.value = value;
    }
  }
  checkForm();
}

function checkForm() {
  const filled = fields.every((field) => field.box.value.trim() !== '');
  $('run').disabled = !filled;
  $('run-hint').hidden = filled && fields.length > 0;
  let hint = fields.length ? '' : 'This pipeline needs no input.';
  const open = countDrafts(stepKey(view.pipeline, '')) + countDrafts('agent ');
  if (open && !view.runId) {
    hint = 'Changes you have not saved are not part of a run.';
    $('run-hint').hidden = false;
  }
  if (!filled) hint = fields.length > 1 ? 'Fill in every box to start.' : 'Fill in the box to start.';
  setText($('run-hint'), hint);
}

$('inputs').addEventListener('input', () => {
  drafts.set(formKey, formValues());
  checkForm();
  schedule();
});
$('run').addEventListener('click', (ev) => { if (isRepeat(ev)) ev.preventDefault(); });
$('form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  once($('run'), async () => {
    const from = view;
    const key = viewKey();
    const result = await post('/api/pipelines/' + encodeURIComponent(view.pipeline) + '/runs', { input: formValues() });
    if (!result.ok) { notify(explain(result)); return; }
    // What was typed in the meantime stays in the boxes.
    if (view === from) drafts.set('run ' + result.data.runId, formValues());
    drafts.delete(key);
    if (view === from) {
      show(newView(from.pipeline, result.data.runId));
      location.hash = 'run=' + result.data.runId;
    }
    // Each run costs money, so a click that was one too many must not start another.
    await pause(STARTED_MS);
  });
});

// ---------- cards ----------
/** The step as it is before any run. */
function unstarted(step) {
  return { id: step.id, agent: step.agent, kind: step.kind, name: step.name, status: 'pending', runId: null, attempts: [], input: null, output: null, error: null, waiting: null, usage: { costUsd: 0 }, startedAt: null, finishedAt: null };
}

function stepIcon(definition) { return definition.icon || KIND_ICONS[definition.kind]; }

/** A few words of a longer text, for a card. */
function brief(value) { return asText(value).replace(/[#*`]+/g, '').replace(/\s+/g, ' ').trim().slice(0, CARD_TEXT); }

function drawCards(run, pipeline) {
  const shown = run ? run.definition : pipeline;
  const infos = new Map();
  const values = run ? run.input : formValues();
  const typed = brief(Object.values(values).filter(Boolean).join(', '));
  const needsInput = Object.keys(shown.input).length > 0;
  infos.set(INPUT, {
    icon: 'flag',
    title: 'Input',
    text: typed || (needsInput ? 'Click to fill it in' : 'Needs no input'),
    status: run ? 'done' : 'pending',
    say: run ? 'Given' : typed || !needsInput ? 'Ready' : 'To fill in',
  });
  shown.steps.forEach((definition, i) => {
    const step = run ? run.steps[i] : unstarted(definition);
    infos.set(definition.id, {
      icon: stepIcon(definition),
      title: definition.id,
      text: !run && hasDraft(stepKey(pipeline.name, definition.id)) ? 'Not saved yet' : definition.summary || definition.agent || 'Waits for your yes',
      status: run ? stepStatus(run, step) : 'pending',
      figures: [step.startedAt && duration(stepTime(run, step)), hasCost(step) && money(step.usage.costUsd)].filter(Boolean).join('  '),
      roles: roles(definition, step, findAgent(definition.agent), run),
      tool: definition.name ? { icon: KIND_ICONS[definition.kind], name: definition.name } : undefined,
    });
  });
  const done = Boolean(run && run.status === 'done');
  infos.set(RESULT, { icon: 'eye', title: 'Result', text: done ? brief(run.output) || 'Empty' : 'Shows when all is done', status: done ? 'done' : 'pending' });
  canvas.draw(viewKey(), shown.steps, infos, view.picked);
}

// ---------- details of the chosen card ----------
let detailsFor = '';

function showDetails(open) {
  if (!open && !$('insp').hidden) without($('insp'), () => { $('insp').hidden = true; });
  $('insp').hidden = !open;
  $('app').classList.toggle('open', open);
}

function drawDetails(run, pipeline) {
  const shown = run ? run.definition : pipeline;
  const isDraft = !run && view.pipeline === DRAFT;
  const index = isDraft ? -1 : shown.steps.findIndex((step) => step.id === view.picked);
  const definition = shown.steps[index];
  const isForm = isDraft ? Boolean(view.picked) : !run && [NEW_STEP, SETTINGS, AGENT].includes(view.picked);
  if (view.picked !== INPUT && view.picked !== RESULT && !definition && !isForm) view.picked = '';
  const isInput = !isDraft && view.picked === INPUT;
  const isResult = !isDraft && view.picked === RESULT;
  showDetails(Boolean(view.picked));

  let head = ['', '', 'spark'];
  if (isInput) head = ['Input', 'What the agents start from', 'flag'];
  if (isResult) head = ['Result', 'What comes out at the end', 'eye'];
  if (definition) head = [definition.id, 'Step ' + (index + 1) + ' of ' + shown.steps.length + ', by ' + (definition.agent || 'you'), stepIcon(definition)];
  if (view.picked === NEW_STEP) head = ['New step', 'In ' + view.pipeline, 'spark'];
  if (view.picked === SETTINGS) head = ['Settings', 'Of ' + view.pipeline, 'list'];
  if (isDraft) head = ['Read the draft', draft.costUsd ? 'By Claude, ' + money(draft.costUsd) : 'An example', 'eye'];
  if (view.picked === AGENT) head = [view.skill || view.agent || 'New agent', view.skill ? 'A skill of ' + view.agent : 'Agent', view.skill ? 'book' : 'chat'];
  setText($('insp-title'), head[0]);
  setText($('insp-about'), head[1]);
  if (detailsFor !== head[2]) {
    detailsFor = head[2];
    $('insp-icon').replaceChildren(icon(head[2]));
  }

  $('form').hidden = !isInput || !pipeline;
  drawGiven(isInput && !pipeline ? run : null);
  drawAsk(run);
  drawEditor(isDraft && view.picked ? DRAFT : isForm || (!run && definition) ? view.picked : '');
  if (isDraft && view.picked !== view.revealed && editor) { view.revealed = view.picked; editor.reveal(view.picked); }
  drawPanel(run, run ? definition : undefined);
  drawTrouble(isResult ? run : null);
  $('result').hidden = !isResult;
  if (isResult) drawResult(run);
}

/** The input of a run whose pipeline is gone, so that there is no form to start it again. */
function drawGiven(run) {
  $('given').hidden = !run;
  if (!run || $('given').dataset.run === run.id) return;
  $('given').dataset.run = run.id;
  const parts = Object.entries(run.input).map(([name, value]) => part(name, el('div', 'text', asText(value))));
  $('given').replaceChildren(el('p', 'hint', 'This pipeline is no longer in the project, so it cannot run again.'), ...parts);
}

// ---------- sign-off and questions ----------
/** The card for the answer a run waits for. */
let ask = null;

function drawAsk(run) {
  const waiting = run && !isOver(run) ? run.steps.filter((step) => step.status === 'waiting') : [];
  // Steps that run together can wait at the same time.
  const index = waiting.length ? run.steps.indexOf(waiting.find((step) => step.id === view.picked) || waiting[0]) : -1;
  const step = index < 0 ? null : run.steps[index];
  if (!step || !step.waiting) {
    if (ask) without($('ask'), () => { $('ask').hidden = true; $('ask').replaceChildren(); });
    ask = null;
    return;
  }
  const questionId = step.waiting.id;
  if (ask && ask.questionId === questionId) {
    showAsk();
    return;
  }
  const make = { signoff: signoffCard, approval: approvalCard }[step.waiting.kind] || questionCard;
  const card = { questionId: questionId, runId: run.id, stepId: step.id, locked: true, sending: false, buttons: [], error: errorLine() };
  ask = card;
  const box = make(card, step, 'Step ' + (index + 1) + ', ' + step.id);
  without($('ask'), () => { $('ask').replaceChildren(box); $('ask').hidden = true; });
  lock(card, true);
  showAsk();
}

/** The card shows with its step. Each time it appears it first ignores clicks for a moment. */
function showAsk() {
  const card = ask;
  const visible = view.picked === card.stepId;
  if ($('ask').hidden !== visible) return;
  if (!visible) { without($('ask'), () => { $('ask').hidden = true; }); return; }
  $('ask').hidden = false;
  if (card.sending || answered.has(card.questionId)) return;
  lock(card, true);
  setTimeout(() => { if (!card.sending && !answered.has(card.questionId)) lock(card, false); }, SETTLE_MS);
}

/** Locked buttons can still have the focus, which `disabled` would not allow. */
function lock(card, locked) {
  card.locked = locked;
  for (const node of card.buttons) node.setAttribute('aria-disabled', String(locked));
}

/** Answer the question of this card, which stays locked once that worked. */
async function sendAnswer(card, tail, body) {
  if (card.locked) return;
  lock(card, true);
  notify('');
  card.error.textContent = '';
  card.sending = true;
  const result = await post(runPath(card.runId, tail), { ...body, questionId: card.questionId });
  card.sending = false;
  if (result.ok) {
    answered.add(card.questionId);
    await loadRun(card.runId);
    return;
  }
  if (result.status === 409 || result.status === 404) {
    // The card is about to go, so the message is shown outside it.
    await loadRun(card.runId);
    if (view.runId === card.runId) notify(explain(result));
  } else card.error.textContent = explain(result);
  lock(card, false);
}

function errorLine() {
  const node = el('p', 'error');
  node.setAttribute('role', 'alert');
  return node;
}

function signoffCard(card, step, where) {
  const payload = step.waiting.payload || {};
  const box = el('div', 'ask');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Sign-off needed');
  const actions = el('div', 'actions');
  const choice = (className, text, decision) => button(className, text, (ev) => {
    if (!isRepeat(ev)) sendAnswer(card, '/signoff', { decision: decision });
  });
  card.buttons = [choice('btn sand', 'Sign off', 'signed'), choice('btn', 'Deny', 'denied')];
  actions.append(...card.buttons, el('span', 'hint', 'Nothing happens until you choose.'));
  const head = el('div');
  head.append(el('p', 'hint', where + ' needs your sign-off'), el('h4', '', step.agent + ' wants to use ' + String(payload.tool || 'a tool')));
  box.append(head, el('pre', 'code', asText(payload.args === undefined ? {} : payload.args)), actions, card.error);
  box.querySelector('pre').tabIndex = 0;
  box.querySelector('pre').setAttribute('aria-label', 'What it will be used with');
  return box;
}

function approvalCard(card, step, where) {
  const { value, backTo } = step.waiting.payload || {};
  const key = 'note ' + step.waiting.id;
  const box = el('div', 'ask');
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', 'Approval needed');
  const head = el('div');
  head.append(el('p', 'hint', where + ' waits for you'), el('h4', '', String(step.waiting.question)));
  const shown = makeText(LONG_TEXT, { pretty: true });
  shown.set(value);
  const field = el('div', 'field');
  const label = el('label', '', backTo ? 'What should change, if anything' : 'Why not, if you say no');
  const note = el('textarea');
  label.htmlFor = note.id = 'approval-note';
  note.rows = 1;
  note.value = answers.get(key) || '';
  note.addEventListener('input', () => answers.set(key, note.value));
  field.append(label, note);
  const choice = (className, text, decision) => button(className, text, (ev) => {
    if (isRepeat(ev)) return;
    if (decision === 'back' && backTo && !note.value.trim()) {
      card.error.textContent = '';
      card.error.textContent = 'Write what should change first.';
      note.focus();
      return;
    }
    sendAnswer(card, '/approval', { decision: decision, note: note.value });
  });
  card.buttons = [choice('btn sand', 'Approve', 'approved'), choice('btn', backTo ? 'Send back to ' + backTo : 'Do not approve', 'back')];
  const actions = el('div', 'actions');
  actions.append(...card.buttons);
  box.append(head, shown.node, field, actions, card.error);
  return box;
}

/** Turns the typed text into the kind of value that was suggested. */
function readAnswer(text, proposal) {
  if (proposal === undefined || proposal === null || typeof proposal === 'string') return { value: text };
  let value;
  try { value = JSON.parse(text); } catch (err) { value = undefined; }
  const kind = (item) => (item === null ? 'null' : Array.isArray(item) ? 'list' : typeof item);
  if (kind(value) === kind(proposal)) return { value: value };
  if (kind(proposal) === 'number') return { problem: 'The answer must be a number.' };
  if (kind(proposal) === 'boolean') return { problem: 'The answer must be true or false.' };
  const marks = Array.isArray(proposal) ? '[ and ]' : '{ and }';
  return {
    problem: value === undefined
      ? 'This is not valid JSON yet. Change only the text between the quotes, and keep every quote, comma and bracket.'
      : 'The answer must be JSON between ' + marks + ', like the suggestion.',
  };
}

function questionCard(card, step, where) {
  const payload = step.waiting.payload || {};
  const proposal = payload.proposal;
  const structured = proposal !== null && typeof proposal === 'object';
  const draftKey = step.runId + JSON.stringify([step.waiting.question, proposal]);
  const box = el('form', 'ask');
  box.setAttribute('aria-label', 'Answer needed');
  const head = el('div');
  head.append(el('p', 'hint', where + ' needs your answer'), el('h4', '', String(step.waiting.question || 'What should happen next?')));
  box.append(head);
  if (payload.feedback) box.append(el('p', 'hint', 'Note: ' + String(payload.feedback)));

  const field = el('div', 'field');
  const label = el('label', '', proposal === undefined || proposal === null ? 'Your answer' : 'Your answer (change the suggestion or send it as it is)');
  const text = el('textarea', structured ? 'mono' : '');
  label.htmlFor = text.id = 'answer';
  text.rows = structured ? 4 : 1;
  text.spellcheck = !structured;
  text.value = answers.has(draftKey) ? answers.get(draftKey) : asText(proposal);
  text.addEventListener('input', () => answers.set(draftKey, text.value));
  field.append(label, text);

  const error = card.error;
  error.id = 'answer-error';
  text.setAttribute('aria-describedby', error.id);
  const send = el('button', 'btn sand', 'Send answer');
  send.type = 'submit';
  send.addEventListener('click', (ev) => { if (isRepeat(ev)) ev.preventDefault(); });
  card.buttons = [send];
  const actions = el('div', 'actions');
  actions.append(send);
  box.append(field, actions, error);
  box.addEventListener('submit', (ev) => {
    ev.preventDefault();
    if (card.locked) return;
    const answer = readAnswer(text.value, proposal);
    if (answer.problem || !text.value.trim()) {
      error.textContent = '';
      error.textContent = answer.problem || 'Type an answer first.';
      text.focus();
      return;
    }
    sendAnswer(card, '/answer', { value: answer.value });
  });
  return box;
}

// ---------- retry ----------
function retryButton(text, runId) { return runButton('btn sand', text, runId, '/retry', {}); }

/** A button that changes a run, or has parts of it run again. */
function runButton(className, text, runId, tail, body) {
  const node = button(className, text, (ev) => {
    if (isRepeat(ev)) return;
    once(node, async () => {
      const result = await post(runPath(runId, tail), body);
      if (!result.ok) notify(explain(result));
      if (view.runId === runId) await loadRun(runId);
      if (result.ok) await pause(STARTED_MS);
    });
  });
  return node;
}

/** Copies what `read` gives at the moment of the click. */
function copyButton(read) {
  return button('btn', 'Copy', async (ev) => {
    const node = ev.currentTarget;
    try {
      await navigator.clipboard.writeText(read());
      setText(node, 'Copied');
      say('Copied');
      setTimeout(() => setText(node, 'Copy'), 2000);
    } catch (err) {
      notify('The browser did not allow copying. Select the text and copy it instead.');
    }
  });
}

// ---------- editing ----------
/** The open form; made anew for each thing that is edited. */
let editor = null;

/** An edit that was not accepted, in words. */
function explainEdit(result) {
  const { error, problems } = result.data || {};
  if (error === 'file_changed') return 'The file was changed in another place just now. Look at it, then save again.';
  if (error === 'undo_gone') return 'This can no longer be undone.';
  if (!Array.isArray(problems) || !problems.length) return explain(result);
  return problems.map((problem) => {
    const text = problem.replace('pipelines/' + (view.pipeline === DRAFT ? draft.values.name : view.pipeline) + '.yaml: ', '');
    return text.charAt(0).toUpperCase() + text.slice(1) + '.';
  }).join('\n');
}

/**
 * Send an edit and take in the project it made.
 * @param done Runs before anything is drawn.
 */
async function sendEdit(url, body, done) {
  const result = await post(url, body);
  if (!result.ok) {
    const changed = Boolean(result.data && result.data.error === 'file_changed');
    if (changed) await loadProject();
    return { ok: false, changed: changed, text: explainEdit(result) };
  }
  projectCount += 1;
  project = result.data.project;
  if (done) done();
  showSaved(project.undo ? project.undo.label : '', allowedWords(result.data.allowed || []));
  draw();
  return { ok: true, name: result.data.name };
}

function pipelinePath(name, tail) { return '/api/pipelines/' + encodeURIComponent(name) + tail; }

function showSaved(text, more) {
  if (!text) { without($('saved'), () => { $('saved').hidden = true; }); return; }
  $('saved-text').textContent = text + '.' + (more ? ' ' + more : '');
  $('undo').hidden = !project.undo;
  $('saved').hidden = false;
}

async function undo() {
  if (!project.undo) return;
  const label = project.undo.label;
  const before = new Set(project.pipelines.map((item) => item.name));
  const result = await sendEdit('/api/edits/' + project.undo.id + '/undo', {});
  if (!result.ok) { notify(result.text); return; }
  showSaved('Undone: ' + label);
  const back = project.pipelines.find((item) => !before.has(item.name));
  if (back) go('pipeline=' + encodeURIComponent(back.name));
  else if (!view.runId && !findPipeline(view.pipeline)) goFirst();
}

function goFirst() {
  const [first] = project.pipelines;
  if (first) go('pipeline=' + encodeURIComponent(first.name));
  else { history.replaceState(null, '', location.pathname); show(newView('', '')); }
}

/** Leave a run for its pipeline as it is now, with this step open. */
function editStep(id) {
  go('pipeline=' + encodeURIComponent(view.pipeline));
  pick(id);
}

function addStep() {
  const { steps } = findPipeline(view.pipeline);
  const at = steps.find((step) => step.id === view.picked) || (view.picked === INPUT ? null : steps[steps.length - 1]);
  view.after = at ? at.id : null;
  pick(NEW_STEP);
}

function editAgent(agent, skill) {
  if (view.picked !== AGENT) view.from = view.picked;
  Object.assign(view, { agent: agent, skill: skill || '', picked: AGENT });
  draw();
  $('insp-body').scrollTop = 0;
  $('insp-title').focus({ preventScroll: true });
}

function makeEditor(target) {
  const name = view.pipeline;
  const common = { pipeline: name, project: () => project, onInput: schedule };
  const change = (body, done) => sendEdit(pipelinePath(name, '/change'), { version: project.versions[name], change: body }, done);
  if (target === DRAFT) {
    return draftForm({
      draft: draft.values,
      onInput: () => { keepDraft(); schedule(); },
      save: saveDraft,
      again: (notes) => askDraft({ text: draft.job, previous: draft.values, notes: notes }),
      discard: () => { setDraft(null); goFirst(); },
    });
  }
  if (target === AGENT) {
    return agentForm({
      ...common, agent: view.agent, skill: view.skill, send: sendEdit, open: editAgent,
      back: () => { if (view.skill) editAgent(view.agent); else pick(view.from); },
    });
  }
  if (target === SETTINGS) {
    return settingsForm({
      ...common,
      change: change,
      copy: async () => {
        const result = await sendEdit('/api/pipelines', { copyOf: name });
        if (result.ok) { go('pipeline=' + encodeURIComponent(result.name)); pick(SETTINGS); }
        return result;
      },
      remove: () => sendEdit(pipelinePath(name, '/delete'), { version: project.versions[name] }, goFirst),
    });
  }
  return stepForm({ ...common, id: target, after: view.after, change: change, pick: pick, editAgent: editAgent });
}

function drawEditor(target) {
  $('editor').hidden = !target;
  if (!target) { editor = null; return; }
  const key = JSON.stringify([view.pipeline, target === DRAFT && draftCount, target, target === AGENT && [view.agent, view.skill], target === NEW_STEP && view.after]);
  if (!editor || editor.id !== key) {
    editor = makeEditor(target);
    editor.id = key;
    const { node } = editor;
    without($('editor'), () => $('editor').replaceChildren(node));
  } else editor.sync();
}

/** Files that cannot be taken in, so that what runs is older than what is on disk. */
function drawBroken() {
  const problems = (project && project.problems) || [];
  $('broken').hidden = !problems.length;
  const more = problems.length > 1 ? ' (and ' + (problems.length - 1) + ' more)' : '';
  setText($('broken'), problems.length ? 'A changed file has a problem, so the last working version is used. ' + problems[0] + more : '');
}

// ---------- drafts ----------
/** A draft was paid for, so a reload must not lose it. */
function keepDraft() {
  try {
    if (draft) sessionStorage.setItem('draft', JSON.stringify(draft));
    else sessionStorage.removeItem('draft');
  } catch (err) { /* The browser keeps nothing; the draft is still here. */ }
}
function setDraft(next) {
  draft = next;
  draftCount += 1;
  keepDraft();
}

let drafting = null;
/** Get a draft and show it. Gives what went wrong, or nothing. */
async function askDraft(body) {
  if (drafting) return 'Claude is already writing another draft.';
  const mine = new AbortController();
  drafting = mine;
  const paid = body.example === undefined;
  if (paid) {
    $('new-stop').hidden = false;
    setText($('new-status'), 'Claude is writing a draft…');
  }
  const result = await post('/api/drafts', body, mine.signal);
  drafting = null;
  without($('new-stop'), () => { $('new-stop').hidden = true; });
  setText($('new-status'), '');
  if (mine.signal.aborted) return 'Stopped.';
  if (!result.ok) return explain(result);
  setDraft({ values: result.data.draft, costUsd: result.data.costUsd, job: body.text || result.data.draft.description });
  if (!$('new-pipeline').hidden) toggleNew(false);
  if (view.pipeline === DRAFT) show(newView(DRAFT, ''));
  else go('draft');
  $('title').focus({ preventScroll: true });
  return '';
}

async function openExample(name) {
  $('new-error').textContent = await askDraft({ example: name });
}

async function saveDraft() {
  const result = await sendEdit('/api/drafts/save', { draft: draft.values }, () => setDraft(null));
  if (!result.ok) return result.text;
  go('pipeline=' + encodeURIComponent(result.name));
  return '';
}

$('new-draft').addEventListener('click', () => once($('new-draft'), async () => {
  const text = $('new-job').value.trim();
  $('new-error').textContent = '';
  if (!text) { $('new-error').textContent = 'Write what it should do first.'; $('new-job').focus(); return; }
  const problem = await askDraft({ text: text });
  $('new-error').textContent = problem;
  if (!problem) $('new-job').value = '';
}));
$('new-stop').addEventListener('click', () => { if (drafting) drafting.abort(); });
$('open-draft').addEventListener('click', () => go('draft'));
$('read-draft').addEventListener('click', () => pick(DRAFT));

function toggleNew(open) {
  $('new-pipeline').hidden = !open;
  $('add-pipeline').hidden = open;
  $('add-pipeline').setAttribute('aria-expanded', String(open));
  $('new-error').textContent = '';
  (open ? $('new-job') : $('add-pipeline')).focus();
}
$('add-pipeline').addEventListener('click', () => toggleNew(true));
$('new-cancel').addEventListener('click', () => { if (drafting) drafting.abort(); toggleNew(false); });
$('new-pipeline').addEventListener('submit', (ev) => {
  ev.preventDefault();
  once($('new-create'), async () => {
    const name = slug($('new-name').value);
    if (!name) { $('new-error').textContent = 'Type a name first.'; $('new-name').focus(); return; }
    const result = await sendEdit('/api/pipelines', { name: name });
    if (!result.ok) { $('new-error').textContent = result.text; return; }
    $('new-name').value = '';
    toggleNew(false);
    go('pipeline=' + encodeURIComponent(name));
    pick(SETTINGS);
  });
});
$('undo').addEventListener('click', () => once($('undo'), undo));
$('saved-close').addEventListener('click', () => showSaved(''));
$('edit-pipeline').addEventListener('click', () => {
  const id = view.picked;
  go('pipeline=' + encodeURIComponent(view.pipeline));
  const steps = findPipeline(view.pipeline).steps;
  pick(steps.some((step) => step.id === id) ? id : steps[0].id);
});
$('add-step').addEventListener('click', addStep);
$('open-settings').addEventListener('click', () => pick(SETTINGS));
window.addEventListener('beforeunload', (ev) => { if (countDrafts('')) ev.preventDefault(); });

// ---------- selected step ----------
const TABS = [['output', 'Output'], ['setup', 'Instructions'], ['input', 'Input'], ['activity', 'Activity']];

/** The parts of the shown step; made anew for each step that is selected. */
let panel = null;

function drawPanel(run, definition) {
  $('step').hidden = !definition;
  if (!definition) { panel = null; return; }
  const key = viewKey() + ' ' + definition.id;
  if (!panel || panel.key !== key) {
    panel = makePanel(run ? run.id : '', definition);
    panel.key = key;
    const nodes = panel.nodes;
    without($('step'), () => $('step').replaceChildren(...nodes));
  }
  panel.update(run, run ? run.steps.find((step) => step.id === definition.id) : unstarted(definition));
}

function part(title, ...nodes) {
  const node = el('div', 'part');
  node.append(el('h4', '', title), ...nodes);
  return node;
}

/** The four parts of a step, one at a time. The arrow keys go from one to the next. */
function makeTabs(panes) {
  const bar = el('div', 'tabs');
  bar.setAttribute('role', 'tablist');
  bar.setAttribute('aria-label', 'Parts of this step');
  const buttons = TABS.map(([id, label]) => {
    const node = button('', label, () => choose(id));
    node.id = 'tab-' + id;
    node.setAttribute('role', 'tab');
    node.setAttribute('aria-controls', 'pane-' + id);
    panes[id].id = 'pane-' + id;
    panes[id].setAttribute('role', 'tabpanel');
    panes[id].setAttribute('aria-labelledby', node.id);
    return node;
  });
  bar.append(...buttons);
  bar.addEventListener('keydown', (ev) => {
    const at = TABS.findIndex(([id]) => id === tab);
    const to = { ArrowRight: at + 1, ArrowLeft: at - 1, Home: 0, End: TABS.length - 1 }[ev.key];
    if (to === undefined) return;
    ev.preventDefault();
    const index = (to + TABS.length) % TABS.length;
    choose(TABS[index][0]);
    buttons[index].focus();
  });
  function choose(id) {
    tab = id;
    paint();
  }
  function paint() {
    TABS.forEach(([id], i) => {
      buttons[i].setAttribute('aria-selected', String(id === tab));
      buttons[i].tabIndex = id === tab ? 0 : -1;
      panes[id].hidden = id !== tab;
    });
  }
  return { bar: bar, paint: paint };
}

/** What the step was told to do, and who does it. */
function makeSetup(definition) {
  const agent = findAgent(definition.agent);
  const nodes = [];
  const now = findPipeline(view.pipeline);
  if (now && now.steps.some((step) => step.id === definition.id)) {
    const row = el('div', 'actions');
    row.append(button('btn', 'Edit this step', () => editStep(definition.id)), el('span', 'hint', 'Counts for new runs. This one stays as it is.'));
    nodes.push(row);
  }
  const work = makeText(LONG_TEXT);
  work.set(definition.input);
  const titles = { check: 'What it checks', approve: 'What you approve', ask: 'What it is asked', skill: 'Its task, with the skill ' + definition.name, workflow: 'What goes into the workflow ' + definition.name };
  nodes.push(part(titles[definition.kind], work.node));
  const list = definition.kind === 'skill' ? 'skills' : 'workflows';
  const used = agent && definition.name && agent[list].find((item) => item.name === definition.name);
  if (used && used.description) nodes.push(part('What the ' + definition.kind + ' does', el('p', 'text', used.description)));
  const extras = [];
  if (definition.beside) extras.push('Runs at the same time as the step before it.');
  if (definition.mayAsk) extras.push('May ask you for what is missing.');
  if (definition.review) extras.push('A reviewer checks the work and can send it back with notes, at most twice.');
  if (definition.kind === 'check') extras.push('The reviewer does this.');
  if (definition.backTo) extras.push('Sends work back to ' + definition.backTo + (definition.kind === 'check' ? ', up to ' + (definition.tries || 1) + (definition.tries > 1 ? ' times.' : ' time.') : ' when you say so.'));
  if (agent && agent.web) extras.push('The agent may search the web and open pages.');
  if (extras.length) nodes.push(part('How it runs', el('p', 'text', extras.join(' '))));
  if (definition.files.length) nodes.push(part('Gets the files of', el('p', 'text', definition.files.join(', '))));
  if (agent) {
    const about = makeText(LONG_TEXT, { pretty: true });
    about.set(agent.about, 'This agent has no text yet.');
    const models = definition.review || definition.kind === 'check'
      ? 'The doer works with ' + shortModel(doerModel(definition, agent)) + ', the reviewer with ' + shortModel(agent.reviewer) + '.'
      : 'Model: ' + doerModel(definition, agent);
    nodes.push(part('About the agent ' + agent.name, el('p', 'hint', 'From agents/' + agent.name + '/AGENT.md. ' + models), about.node));
  }
  return nodes;
}

function makePanel(runId, definition) {
  const status = el('span');
  const time = el('strong');
  const cost = el('strong');
  const tries = el('span', 'figure');
  const totals = el('div', 'totals');
  const timeBox = el('span', 'figure', 'Time');
  const costBox = el('span', 'figure', 'Cost');
  timeBox.append(time);
  costBox.append(cost);
  totals.append(status, tries, timeBox, costBox);

  const problem = el('div', 'problem');
  const problemText = el('p', 'error');
  const retry = el('div', 'actions');
  const accept = runButton('btn', 'Accept it anyway', runId, '/steps/' + encodeURIComponent(definition.id) + '/accept', {});
  retry.append(retryButton('Retry from this step', runId), accept, el('span', 'hint', 'Steps that are done are not run again.'));
  problem.append(problemText, retry);

  const input = makeText(LONG_TEXT);
  const output = makeText(LONG_TEXT, { pretty: true });
  let answer = '';
  const copy = copyButton(() => answer);
  copy.hidden = true;
  const copyRow = el('div', 'actions');
  const change = button('btn', 'Edit', () => editing.open(answer));
  copyRow.append(copy, change);
  const editing = makeOutputEditor(runId, definition, output.node, copyRow);
  const versions = makeVersions(runId, definition.id);
  const again = el('div', 'actions edit-more');
  const only = runButton('btn', 'Run only this step', runId, '/rerun', { step: definition.id, mode: 'only' });
  const onward = runButton('btn', 'Run from here on', runId, '/rerun', { step: definition.id, mode: 'onward' });
  again.append(only, onward);

  const now = el('p', 'hint');
  const list = el('ol', 'events');

  const reviews = makeReviews();
  const files = el('div', 'files');
  const filesNote = el('p', 'hint');
  const filesPart = part('Files', filesNote, files);
  filesPart.hidden = true;

  const panes = { output: el('div', 'pane'), setup: el('div', 'pane'), input: el('div', 'pane'), activity: el('div', 'pane') };
  panes.output.append(problem, versions.node, output.node, editing.node, copyRow, reviews.node, filesPart, again);
  panes.setup.append(...makeSetup(definition));
  panes.input.append(input.node);
  panes.activity.append(now, list);
  const tabs = makeTabs(panes);

  const rows = new Map();
  const self = {
    key: '',
    runId: runId,
    stepId: definition.id,
    nodes: [totals, tabs.bar, ...Object.values(panes)],
    filesPart: filesPart,
    filesNote: filesNote,
    files: files,
    fileItems: new Map(),
    fileRequest: 0,
    fileTimer: null,
    settled: false,
    loaded: '',
    update(current, step) {
      const state = current ? stepStatus(current, step) : 'pending';
      tabs.paint();
      timeBox.hidden = !step.startedAt;
      costBox.hidden = !hasCost(step);
      setStatus(status, state);
      setText(time, step.startedAt ? duration(stepTime(current, step)) : '');
      setText(cost, money(step.usage.costUsd));
      setText(tries, step.attempts.length > 1 ? 'Try ' + step.attempts.length : '');
      tries.hidden = step.attempts.length < 2;

      setText(problemText, step.error ? step.error.message : '');
      accept.hidden = !step.error || !['check_failed', 'not_approved'].includes(step.error.code);
      const broken = step.status === 'failed';
      if (!broken && !problem.hidden) without(problem, () => { problem.hidden = true; });
      else problem.hidden = !broken;

      input.set(step.input, 'What the step gets appears here when it starts.');
      reviews.update(step);
      const waitingFor = { pending: 'Nothing yet. It appears here when the step is done.', queued: 'Starts when its agent is free.', running: 'Working on it…', waiting: 'Goes on after your answer.' };
      if (step.reviewing) Object.assign(waitingFor, { queued: 'The work is done. The reviewer starts when its agent is free.', running: 'The work is done. The reviewer is checking it…' });
      output.set(step.output, waitingFor[state] || 'No output.');
      answer = asText(step.output);
      const over = Boolean(current && isOver(current));
      copy.hidden = !answer;
      change.hidden = !over;
      setText(change, answer ? 'Edit' : 'Write it yourself');
      editing.update(over, step.output);
      copyRow.hidden = editing.isOpen() || (!answer && !over);
      versions.update(over, step);
      again.hidden = !over;

      const shown = describeActivity(definition, step, events);
      place(list, shown.flatMap(({ runId: by, who, rows: items }) => {
        const nodes = items.map((item) => {
          if (!rows.has(item.key)) rows.set(item.key, makeEventRow());
          return rows.get(item.key).update(item);
        });
        if (!who) return nodes;
        if (!rows.has(by)) rows.set(by, el('li', 'event-who', who));
        return [rows.get(by), ...nodes];
      }));
      const count = shown.reduce((sum, { rows: items }) => sum + items.length, 0);
      const last = shown[shown.length - 1];
      const newest = last && (last.who ? last.who + ', ' : '') + last.rows[last.rows.length - 1].label;
      setText(now, last ? count + (count === 1 ? ' event' : ' events') + ', the newest: ' + newest : 'Nothing yet');

      // Both belong to one agent run, and files change until it stops.
      const settled = !['running', 'queued', 'pending'].includes(state);
      const key = step.runId + ' ' + state;
      if (key !== self.loaded) {
        self.loaded = key;
        self.settled = settled;
        if (step.runId) { loadEvents(self); loadFiles(self); }
        else showFiles(self, []);
      }
    },
  };
  return self;
}

/** What the reviewer said in each round, the newest first. */
function makeReviews() {
  const note = el('p', 'hint', 'These reviews are not about the output above.');
  const list = el('ol', 'rounds');
  const node = part('Reviews', note, list);
  const known = new Map();
  function makeRound() {
    const head = el('h5', 'round-head');
    const notes = makeText(LONG_TEXT, { pretty: true });
    const work = makeText(LONG_TEXT, { pretty: true });
    const more = el('details', 'more-fields');
    more.append(el('summary', '', 'The work it judged'), work.node);
    const item = el('li');
    item.append(head, notes.node, more);
    return {
      update(round) {
        setText(head, 'Round ' + round.number + ': ' + round.verdict + ', ' + clock(round.at));
        head.className = 'round-head ' + (round.verdict === 'Passed' ? 'good' : 'bad');
        notes.set(round.notes);
        more.hidden = round.work === null;
        work.set(round.work, 'Nothing was handed in.');
        return item;
      },
    };
  }
  return {
    node: node,
    update(step) {
      const shown = rounds(step);
      node.hidden = !shown.list.length;
      note.hidden = !shown.outdated;
      place(list, shown.list.map((round) => {
        const key = round.number + round.at;
        if (!known.has(key)) known.set(key, makeRound());
        return known.get(key).update(round);
      }));
    },
  };
}

/** Lets a person change what a step made. */
function makeOutputEditor(runId, definition, shown, row) {
  const key = 'output ' + runId + ' ' + definition.id;
  const node = el('form', 'edit');
  const box = el('textarea', definition.kind === 'workflow' ? 'mono' : '');
  box.rows = 10;
  box.setAttribute('aria-label', 'Output of ' + definition.id);
  box.addEventListener('input', () => answers.set(key, box.value));
  const error = errorLine();
  const actions = el('div', 'actions');
  const submit = el('button', 'btn sand', 'Save');
  submit.type = 'submit';
  const close = () => { answers.delete(key); node.hidden = true; shown.hidden = row.hidden = false; schedule(); };
  actions.append(submit, button('btn', 'Cancel', () => without(node, close)), el('span', 'hint', 'The old version is kept.'));
  node.append(box, error, actions);
  let was;
  function open(text) {
    box.value = answers.has(key) ? answers.get(key) : text;
    answers.set(key, box.value);
    node.hidden = false;
    shown.hidden = row.hidden = true;
  }
  node.hidden = true;
  node.addEventListener('submit', (ev) => {
    ev.preventDefault();
    const answer = readAnswer(box.value, was);
    error.textContent = '';
    if (answer.problem || !box.value.trim()) { error.textContent = answer.problem || 'Write something first.'; return; }
    once(submit, async () => {
      const result = await post(stepPath(runId, definition.id, '/output'), { value: answer.value });
      if (!result.ok) { error.textContent = explain(result); return; }
      without(node, close);
      await loadRun(runId);
    });
  });
  return {
    node: node,
    open: (text) => { open(text); box.focus(); },
    isOpen: () => !node.hidden,
    update(over, output) {
      was = output;
      if (over && node.hidden && answers.has(key)) open('');
    },
  };
}

/** The earlier outputs of a step, to go back to one. */
function makeVersions(runId, stepId) {
  const node = el('div', 'field');
  const label = el('label', '', 'Version');
  const list = el('select');
  label.htmlFor = list.id = 'versions';
  node.append(label, list);
  let key = '';
  list.addEventListener('change', async () => {
    notify('');
    const result = await post(stepPath(runId, stepId, '/version'), { version: Number(list.value) });
    if (!result.ok) notify(explain(result));
    key = '';
    await loadRun(runId);
  });
  return {
    node: node,
    update(over, step) {
      const all = step.versions || [];
      node.hidden = !over || all.length < 2 || !step.output;
      const now = JSON.stringify([all.map((item) => item.at), step.version]);
      if (key === now) return;
      key = now;
      list.replaceChildren(...all.map((item, i) => {
        const option = el('option', '', (i + 1) + ', ' + clock(item.at) + (item.by === 'you' ? ', edited by you' : '') + (i === all.length - 1 ? ', newest' : ''));
        option.value = String(i);
        return option;
      }));
      list.value = String(step.version);
    },
  };
}

async function loadEvents(target) {
  const result = await request(stepPath(target.runId, target.stepId, '/events'));
  if (!result.ok || view.runId !== target.runId) return;
  takeEvents(result.data.events);
  schedule();
}

// ---------- activity ----------
function makeEventRow() {
  const node = el('li');
  const time = el('time');
  const main = el('div', 'event-main');
  const label = el('span', 'event-label');
  const text = makeText(LONG_EVENT);
  main.append(label, text.node);
  node.append(time, main);
  return {
    update(item) {
      setText(time, clock(item.at, true));
      label.className = 'event-label' + (item.bad ? ' bad' : '');
      setText(label, item.label);
      text.node.hidden = !item.text;
      text.set(item.text);
      return node;
    },
  };
}

// ---------- files ----------
function loadFilesSoon(target) {
  if (target.fileTimer) return;
  target.fileTimer = setTimeout(() => { target.fileTimer = null; loadFiles(target); }, 1000);
}

async function loadFiles(target) {
  if (target !== panel) return;
  const number = (target.fileRequest += 1);
  const result = await request(stepPath(target.runId, target.stepId, '/files'));
  if (target !== panel || number !== target.fileRequest) return;
  if (result.ok) showFiles(target, result.data.files);
  else if (result.status === 410) showFiles(target, [], 'The files of this step were cleaned up after a while and are no longer here.');
}

function showFiles(target, files, note) {
  target.filesPart.hidden = !files.length && !note;
  setText(target.filesNote, note || '');
  target.filesNote.hidden = !note;
  let media = 0;
  place(target.files, files.map((file) => {
    const kind = (PREVIEWS.find((item) => item[1].test(file.path)) || [])[0];
    // An unchanged file keeps its node, and with it a video that is playing.
    const key = JSON.stringify([panel.loaded.split(' ')[0], file.path, file.size]);
    if (!target.fileItems.has(key)) target.fileItems.set(key, { node: makeFile(target, file), previewed: false });
    const item = target.fileItems.get(key);
    if (kind && kind !== 'img') media += 1;
    // A file that is still being written is not ready to look at.
    if (kind && target.settled && !item.previewed) {
      item.previewed = true;
      item.node.append(makePreview(target, file, kind, media > 2));
    }
    return item.node;
  }));
}

function fileUrl(target, file) {
  return stepPath(target.runId, target.stepId, '/file?path=' + encodeURIComponent(file.path));
}

function makeFile(target, file) {
  const node = el('div', 'file');
  const row = el('div', 'file-row');
  const link = el('a', '', 'Download');
  link.href = fileUrl(target, file);
  link.setAttribute('download', file.path.split('/').pop());
  link.setAttribute('aria-label', 'Download ' + file.path);
  row.append(el('span', 'file-path', file.path), el('span', 'file-size', bytes(file.size)), link);
  node.append(row);
  return node;
}

function makePreview(target, file, kind, lazy) {
  const media = el(kind);
  if (kind === 'img') {
    media.alt = file.path;
    media.loading = 'lazy';
  } else {
    media.controls = true;
    // Each loading file holds a connection, and a browser has only a few for one address.
    media.preload = lazy ? 'none' : 'metadata';
    media.setAttribute('aria-label', file.path);
  }
  media.addEventListener('error', () => media.replaceWith(el('p', 'hint', 'No preview for this file. Download it to open it.')));
  media.src = fileUrl(target, file);
  return media;
}

// ---------- result ----------
/** The run whose failure is shown, as it is not the failure of a step. */
let troubleId = '';

function drawTrouble(run) {
  const stuck = Boolean(run && run.status === 'failed' && !run.steps.some((step) => step.status === 'failed'));
  const id = stuck ? run.id : '';
  if (id === troubleId) return;
  troubleId = id;
  without($('trouble'), () => {
    $('trouble').hidden = !stuck;
    $('trouble').replaceChildren();
    if (!stuck) return;
    const actions = el('div', 'actions');
    actions.append(retryButton('Retry', id), el('span', 'hint', 'Steps that are done are not run again.'));
    const reason = run.error ? ': ' + run.error.message : '.';
    $('trouble').append(el('p', 'error', 'The run could not be finished' + reason), actions);
  });
}

let result = null;

function drawResult(run) {
  const id = run ? run.id : '';
  if (!result || result.runId !== id) {
    result = { runId: id, text: makeText(Infinity, { pretty: true }), answer: '' };
    const made = result;
    result.copy = copyButton(() => made.answer);
    const actions = el('div', 'actions');
    actions.append(result.copy);
    $('result').replaceChildren(result.text.node, actions);
  }
  let text = 'Appears here when the run is finished.';
  if (run && run.status === 'queued') text = 'Starts when another run finishes or waits for you.';
  if (run && run.status === 'done') text = 'The run finished without a result text.';
  if (run && run.status === 'failed') {
    const at = run.steps.findIndex((step) => step.status === 'failed');
    text = 'No result, because ' + (at < 0 ? 'the run could not be finished.' : 'step ' + (at + 1) + ', ' + run.steps[at].id + ', failed.');
  }
  result.answer = run && run.status === 'done' ? asText(run.output) : '';
  result.copy.hidden = !result.answer;
  result.text.set(result.answer ? run.output : null, text);
}

// ---------- what goes on now ----------
let dockKey = '';
let dockLive = null;

/** The one thing to know about the run: who works, what it waits for, or how it ended. */
function dockState(run) {
  const old = isOver(run) ? run.steps.filter((step) => step.changed).length : 0;
  if (old && run.status !== 'failed') {
    return { icon: 'refresh', title: old === 1 ? 'One step is out of date' : old + ' steps are out of date', text: 'What they use has changed.', run: run.id, label: 'Run them again', tail: '/rerun', body: { mode: 'changed' } };
  }
  if (run.status === 'stopped') return { icon: 'flag', title: 'Stopped', text: 'Steps that are done stay.', run: run.id, label: 'Continue', tail: '/retry', body: {} };
  if (run.status === 'queued') return { icon: 'list', title: 'In line', text: 'Starts when another run finishes or waits for you.' };
  if (run.status === 'done') return { icon: 'check', title: 'Finished', text: 'The result is ready.', action: 'Read the result', target: RESULT };
  const at = run.status === 'waiting' || run.status === 'failed'
    ? run.steps.findIndex((step) => step.status === run.status)
    : stepAtWork(run.steps);
  const step = run.steps[at];
  if (run.status === 'failed') {
    if (!step) return { icon: 'x', title: 'The run could not be finished', text: run.error ? run.error.message : '', action: 'See why', target: RESULT };
    return { icon: 'x', title: step.id + ' failed', text: step.error ? step.error.message : '', action: 'See why', target: step.id };
  }
  if (!step) return null;
  const made = stepIcon(run.definition.steps[at]);
  if (run.status === 'waiting') {
    const need = { signoff: 'your sign-off', approval: 'your approval' }[step.waiting && step.waiting.kind] || 'your answer';
    return { icon: made, title: step.id + ' needs ' + need, text: 'The run waits until you choose.', action: 'Open it', target: step.id };
  }
  return { icon: made, ...whoWorks(run.definition.steps[at], step) };
}

function drawDock(run) {
  let state = run ? dockState(run) : null;
  if (state && state.target && state.target === view.picked) state = null;
  const key = JSON.stringify(state);
  if (key !== dockKey) {
    dockKey = key;
    without($('dock'), () => {
      $('dock').hidden = !state;
      $('dock').replaceChildren();
      dockLive = null;
      if (!state) return;
      const head = el('div', 'dock-head');
      const box = el('span', 'node-icon');
      box.append(icon(state.icon));
      const words = el('div', 'dock-words');
      words.append(el('span', 'dock-title', state.title), el('span', 'dock-text hint', state.text));
      head.append(box, words);
      if (state.run) head.append(runButton('btn sand', state.label, state.run, state.tail, state.body));
      if (state.action) head.append(button('btn sand', state.action, () => pick(state.target)));
      $('dock').append(head);
      if (state.live) {
        const frame = el('div', 'dock-live');
        dockLive = el('div');
        frame.append(dockLive);
        $('dock').append(frame);
      }
    });
  }
  if (!dockLive) return;
  const rows = describeEvents(events.get(state.live) || []);
  const last = rows[rows.length - 1];
  setText(dockLive, last ? last.label + (last.text ? ': ' + asText(last.text).slice(-600) : '') : 'Thinking…');
}

// ---------- start ----------
$('brand').prepend(logo());
$('notice-close').addEventListener('click', () => without($('notice'), () => notify('')));
$('side-toggle').addEventListener('click', () => toggleSide(!$('side').classList.contains('open')));
document.addEventListener('keydown', (ev) => {
  if (ev.key !== 'Escape') return;
  if ($('side').classList.contains('open')) {
    toggleSide(false);
    $('side-toggle').focus();
  } else if (view.picked) closeDetails();
});
$('insp-close').append(icon('x'));
$('insp-close').addEventListener('click', closeDetails);
$('open-input').addEventListener('click', openInput);
$('stop').addEventListener('click', () => once($('stop'), async () => {
  const id = view.runId;
  const result = await post(runPath(id, '/stop'), {});
  if (!result.ok) notify(explain(result));
  await loadRun(id);
}));
$('update-run').addEventListener('click', () => once($('update-run'), async () => {
  const id = view.runId;
  const result = await post(runPath(id, '/update'), {});
  if (!result.ok) notify(explain(result));
  await loadRun(id);
}));
$('zoom-in').addEventListener('click', () => canvas.zoomBy(0.12));
$('zoom-out').addEventListener('click', () => canvas.zoomBy(-0.12));
$('zoom-fit').addEventListener('click', () => canvas.zoomBy(0));
window.addEventListener('hashchange', route);
try { draft = JSON.parse(sessionStorage.getItem('draft')); } catch (err) { /* None was kept. */ }
const start = readHash();
view = newView(start.pipeline || '', start.run || '');
connect();
