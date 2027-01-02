import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ICONS, STEP_ICONS } from '../src/pipeline/page/icons.js';
import { INPUT, makeLanes, RESULT, usedBy } from '../src/pipeline/page/layout.js';
import { activityRuns, allowedWords, describeActivity, describeEvents, doerModel, parseProse, roles, rounds, sameWork, scheduleWords, shownRuns, startedWords, stepAtWork, stepNews, stepStatus, whoWorks, WORDS } from '../src/pipeline/page/text.js';

const folder = new URL('../src/pipeline/page/', import.meta.url);
const html = await readFile(new URL('index.html', folder), 'utf8');
const names = (await readdir(folder)).filter((name) => name.endsWith('.js'));
const scripts = new Map(await Promise.all(names.map(async (name) => [name, await readFile(new URL(name, folder), 'utf8')])));

const steps = (...ids) => ids.map((id) => ({ id }));
const plain = (text) => [{ text, kind: 'plain' }];

test('the page has one element for each part', () => {
  for (const id of ['pipelines', 'runs', 'inputs', 'run', 'steps', 'ask', 'step', 'result', 'dock', 'schedule']) {
    assert.equal(html.split(` id="${id}"`).length - 1, 1, id);
  }
});

test('every element the script asks for is on the page', () => {
  for (const [, id] of scripts.get('page.js').matchAll(/\$\('([^']+)'\)/g)) {
    assert.ok(html.includes(` id="${id}"`), id);
  }
});

test('the scripts never turn text into HTML and never open a browser dialog', () => {
  assert.ok(scripts.size >= 5);
  for (const [name, script] of scripts) {
    assert.doesNotMatch(script, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|srcdoc/, name);
    assert.doesNotMatch(script, /\b(alert|confirm|prompt)\s*\(/, name);
  }
});

test('the page and its scripts load nothing from another website', async () => {
  const css = await readFile(new URL('page.css', folder), 'utf8');
  for (const text of [html, css, ...scripts.values()]) {
    const found = (text.match(/https?:\/\/[^\s'")]+/g) ?? []).filter((url) => !url.startsWith('http://www.w3.org/'));
    assert.deepEqual(found, []);
  }
});

test('the page tells how to make the first pipeline', () => {
  const text = html.replace(/<[^>]+>/g, '');
  assert.ok(text.includes('No pipelines yet. Press New pipeline to make the first one.'));
});

test('every icon a step may use has a drawing', () => {
  for (const name of STEP_ICONS) assert.ok(ICONS[name], name);
});

test('cards without stages go in rows, none of them alone', () => {
  assert.deepEqual(makeLanes(steps('a', 'b'), 4), [{ title: '', columns: [[INPUT], ['a'], ['b'], [RESULT]] }]);
  assert.deepEqual(makeLanes(steps('a', 'b', 'c'), 4).map((lane) => lane.columns.flat()), [[INPUT, 'a', 'b'], ['c', RESULT]]);
  assert.deepEqual(makeLanes(steps('a', 'b', 'c', 'd', 'e', 'f', 'g'), 4).map((lane) => lane.columns.length), [4, 3, 2]);
  assert.deepEqual(makeLanes(steps('a', 'b', 'c', 'd', 'e'), Infinity).map((lane) => lane.columns.length), [7]);
});

test('a stage holds the steps until the next one, and its title shows once', () => {
  const list = [{ id: 'a', stage: 'Find' }, { id: 'b' }, { id: 'c', stage: 'Write' }, { id: 'd', stage: 'Write' }, { id: 'e' }, { id: 'f' }];
  assert.deepEqual(makeLanes(list, 4), [
    { title: 'Find', columns: [[INPUT], ['a'], ['b']] },
    { title: 'Write', columns: [['c'], ['d'], ['e']] },
    { title: '', columns: [['f'], [RESULT]] },
  ]);
  assert.deepEqual(makeLanes([{ id: 'a' }, { id: 'b', stage: 'Write' }], 4).map((lane) => lane.title), ['', 'Write']);
});

test('finds what a step uses in text, in workflow input and in files', () => {
  assert.deepEqual(usedBy({ input: 'About {{input.topic}} and {{ steps.a-1.output }}, {{steps.a-1.output}}' }), [INPUT, 'a-1']);
  assert.deepEqual(usedBy({ input: { list: ['{{steps.b.output.file}}'], n: 3, none: null }, files: ['c'] }), ['c', 'b']);
  assert.deepEqual(usedBy({ input: 'Nothing' }), []);
});

test('reads the marks Claude uses in an answer, and leaves the rest as it is', () => {
  const text = '### 1. Title\nOne **bold** `code`\ntwo\n\nnew\n- a\n- b\n3. c\n4. d\n```js\n# not a title\n```\n2 * 3 * 4 <b>x</b>';
  assert.deepEqual(parseProse(text), [
    { kind: 'heading', lines: [plain('1. Title')] },
    {
      kind: 'paragraph',
      lines: [
        [...plain('One '), { text: 'bold', kind: 'bold' }, ...plain(' '), { text: 'code', kind: 'code' }],
        plain('two'),
      ],
    },
    { kind: 'paragraph', lines: [plain('new')] },
    { kind: 'bullets', lines: [plain('a'), plain('b')] },
    { kind: 'numbers', start: 3, lines: [plain('c'), plain('d')] },
    { kind: 'code', lines: [plain('# not a title')] },
    { kind: 'paragraph', lines: [plain('2 * 3 * 4 <b>x</b>')] },
  ]);
});

test('a numbered list with empty lines in between stays one list', () => {
  assert.deepEqual(parseProse('1. a\n\n2. b').map((block) => block.lines.length), [2]);
});

test('joins the pieces of one thought', () => {
  const rows = describeEvents([
    { seq: 1, type: 'thinking', callId: 7, text: 'Two ' },
    { seq: 2, type: 'thinking', callId: 7, text: 'parts' },
    { seq: 3, type: 'tool_result', tool: 'publish', ok: false },
  ]);
  assert.deepEqual(rows.map((row) => [row.label, row.text, row.bad]), [['Thinking', 'Two parts', false], ['publish failed', '', true]]);
});

test('steps that run together share a column, which counts as one', () => {
  const list = [{ id: 'a' }, { id: 'b', beside: true }, { id: 'c' }, { id: 'd' }];
  assert.deepEqual(makeLanes(list, 5), [{ title: '', columns: [[INPUT], ['a', 'b'], ['c'], ['d'], [RESULT]] }]);
});

test('a step waiting for its agent shows In line, not Running', () => {
  const run = { status: 'running' };
  assert.equal(WORDS[stepStatus(run, { status: 'running', inLine: true })], 'In line');
  assert.equal(WORDS[stepStatus(run, { status: 'running', inLine: false })], 'Running');
  assert.equal(stepStatus(run, { status: 'running' }), 'running');
  assert.equal(stepStatus(run, { status: 'done', changed: true }), 'changed');
  assert.equal(stepStatus({ status: 'failed' }, { status: 'running', inLine: true }), 'stopped');
});

test('the step at work is one that works, before one in line', () => {
  const inLine = { status: 'running', inLine: true };
  assert.equal(stepAtWork([{ status: 'done' }, inLine, { status: 'running' }]), 2);
  assert.equal(stepAtWork([{ status: 'done' }, inLine]), 1);
  assert.equal(stepAtWork([{ status: 'done' }]), -1);
});

test('the news about steps says In line for a step that waits for its agent', () => {
  const run = (...list) => ({ status: 'running', steps: list });
  const pending = { id: 'a', status: 'pending' };
  const inLine = { id: 'a', status: 'running', inLine: true };
  const working = { id: 'a', status: 'running', inLine: false };
  assert.deepEqual(stepNews(run(pending), run(inLine)), [['a', 'Step 1, a: In line']]);
  assert.deepEqual(stepNews(run(inLine), run(working)), [['a', 'Step 1, a: Running']]);
  assert.deepEqual(stepNews(run(working), run(working)), []);
  assert.deepEqual(stepNews(run(working), run(pending)), []);
});

test('the list of pipelines shows a run that waits for you before a newer one', () => {
  const run = (pipeline, day, status) => ({ pipeline, createdAt: `2027-01-0${day}T00:00:00.000Z`, status });
  const waiting = run('reel', 2, 'waiting');
  const runs = [run('reel', 1, 'waiting'), run('reel', 4, 'done'), waiting, run('reel', 3, 'running'), run('news', 1, 'done'), run('news', 2, 'failed')];
  for (const list of [runs, runs.toReversed()]) {
    const shown = shownRuns(list);
    assert.deepEqual([...shown.keys()].sort(), ['news', 'reel']);
    assert.equal(shown.get('reel'), waiting);
    assert.equal(shown.get('news').status, 'failed');
  }
});

// ---------- schedules ----------
/** The words in this time zone, on Monday the 4th of January 2027 at 10:30 there. */
function wordsIn(t, zone, now) {
  const before = process.env.TZ;
  process.env.TZ = zone;
  t.after(() => {
    if (before === undefined) delete process.env.TZ;
    else process.env.TZ = before;
  });
  return (over) => scheduleWords({ next: null, paused: false, skipped: null, ...over }, new Date(now));
}

test('the next run is told in the local time of the browser', (t) => {
  const words = wordsIn(t, 'Asia/Kolkata', '2027-01-04T05:00:00.000Z');
  const next = (at) => words({ next: at }).next;
  assert.equal(next('2027-01-04T18:29:00.000Z'), 'Next run: today 23:59');
  assert.equal(next('2027-01-04T18:30:00.000Z'), 'Next run: tomorrow 00:00');
  assert.equal(next('2027-01-06T03:30:00.000Z'), 'Next run: Wed 09:00');
  assert.equal(next('2027-01-10T03:30:00.000Z'), 'Next run: Sun 09:00');
  // Not "Mon", which could be today.
  assert.equal(next('2027-01-11T03:30:00.000Z'), 'Next run: Jan 11, 09:00');
  assert.equal(next('2028-02-29T03:30:00.000Z'), 'Next run: Feb 29, 2028, 09:00');
});

test('the days of the next run are right over a change of summer time', (t) => {
  const words = wordsIn(t, 'Europe/Berlin', '2027-03-27T22:30:00.000Z');
  assert.equal(words({ next: '2027-03-28T01:30:00.000Z' }).next, 'Next run: tomorrow 03:30');
  assert.equal(words({ next: '2027-03-28T22:30:00.000Z' }).next, 'Next run: Mon 00:30');
});

test('a schedule that is paused or rests says so and promises no time', () => {
  const words = (over) => scheduleWords({ next: null, paused: false, skipped: null, ...over }, new Date());
  assert.deepEqual(words({ paused: true }), { next: 'The schedule is paused. No run starts by itself.', skipped: '' });
  assert.equal(words({}).next, 'No run starts by itself until the problem in the changed files is fixed.');
});

test('a time that was skipped is told with its reason', (t) => {
  const words = wordsIn(t, 'Asia/Kolkata', '2027-01-04T05:00:00.000Z');
  const skipped = (at, reason = 'the last scheduled run was not finished') => words({ skipped: { at, reason } }).skipped;
  assert.equal(skipped('2027-01-04T03:30:00.000Z'), 'Skipped today 09:00: the last scheduled run was not finished.');
  assert.equal(skipped('2027-01-03T03:30:00.000Z'), 'Skipped yesterday 09:00: the last scheduled run was not finished.');
  assert.equal(skipped('2026-12-31T03:30:00.000Z', 'the run could not start: no room.'), 'Skipped Dec 31, 2026, 09:00: the run could not start: no room.');
});

test('a run says when a schedule started it', () => {
  assert.equal(startedWords({ startedBy: 'schedule' }), 'Started by the schedule');
  assert.equal(startedWords({ startedBy: 'person' }), '');
});

test('says which tools a changed step may now use without asking', () => {
  assert.equal(allowedWords([]), '');
  assert.equal(allowedWords(['post-message']), 'post-message in this step runs without asking, as "allow" in the file names it.');
  assert.equal(allowedWords(['pay', 'post-message']), 'pay and post-message in this step run without asking, as "allow" in the file names them.');
});

test('a pipeline that no longer allows a tool of the run is another one, and one that allows more is not', () => {
  const made = (allow, over) => ({ name: 'post', description: '', input: {}, output: 'x', steps: [{ id: 'a', agent: 'writer', input: 'Write' }], allow, ...over });
  const same = (before, now) => sameWork(made(before), made(now));
  assert.deepEqual([same(['pay', 'post'], ['post']), same(['post'], []), same(['post'], ['pay'])], [false, false, false]);
  assert.deepEqual([same(['pay', 'post'], ['post', 'pay']), same(['post'], ['pay', 'post']), same([], ['post'])], [true, true, true]);
  assert.equal(same(undefined, ['post']), true, 'a run of an earlier version');
  assert.equal(sameWork(made([]), made([], { description: 'new' })), true);
  assert.equal(sameWork(made([]), made([], { steps: [] })), false);
});

// ---------- a doer and a reviewer ----------
const AGENT = { name: 'writer', model: 'claude-code/sonnet', reviewer: 'claude-code/opus' };
const REVIEWED = { id: 'write', kind: 'ask', review: true };
const CHECK = { id: 'look', kind: 'check' };
const stepRun = (over) => ({ id: 'write', status: 'pending', runId: null, attempts: [], output: null, error: null, ...over });
const round = (number, passed, output = `work ${number}`) => ({ runId: `d${number}`, reviewId: `r${number}`, at: `2027-01-02T00:0${number}:00.000Z`, passed, notes: `note ${number}`, output });
/** What the doer and the reviewer show, in short. */
const statesOf = (over, definition = REVIEWED, run = { status: 'running' }) => roles(definition, stepRun(over), AGENT, run).map((role) => role.state);

test('only a reviewed step has a doer and a reviewer, each with its model', () => {
  const run = { status: 'running' };
  assert.deepEqual(roles(REVIEWED, stepRun(), AGENT, run), [
    { who: 'Doer', model: 'sonnet', state: 'Not started' },
    { who: 'Reviewer', model: 'opus', state: 'Not started' },
  ]);
  assert.deepEqual(roles(CHECK, stepRun(), AGENT, run), [{ who: 'Reviewer', model: 'opus', state: 'Not started' }]);
  for (const kind of ['ask', 'skill', 'workflow', 'approve']) assert.equal(roles({ id: 'a', kind }, stepRun(), AGENT, run), null);
  // Before any run, and with an agent that is gone.
  assert.deepEqual(roles(REVIEWED, stepRun(), undefined, undefined).map((role) => [role.model, role.state]), [['', 'Not started'], ['', 'Not started']]);
});

test('the states of the doer and the reviewer while the step goes on', () => {
  const first = { status: 'running', runId: 'd1', attempts: ['d1'] };
  assert.deepEqual(statesOf({ ...first, inLine: true }), ['In line', 'Not started']);
  assert.deepEqual(statesOf(first), ['Working', 'Not started']);
  assert.deepEqual(statesOf({ ...first, status: 'waiting' }), ['Waiting for you', 'Not started']);
  const review = { ...first, reviewId: 'r1', reviewing: true };
  assert.deepEqual(statesOf({ ...review, inLine: true }), ['Done', 'In line']);
  assert.deepEqual(statesOf(review), ['Done', 'Reviewing']);
  // `reviewId` still names the review before.
  const redo = { status: 'running', runId: 'd2', attempts: ['d1', 'd2'], reviewId: 'r1', reviewing: false, reviews: [round(1, false)] };
  assert.deepEqual(statesOf(redo), ['Working again, round 2', 'Sent it back']);
  assert.deepEqual(statesOf({ ...redo, inLine: true }), ['In line', 'Sent it back']);
  assert.deepEqual(statesOf({ ...redo, reviewId: 'r2', reviewing: true }), ['Done', 'Reviewing']);
});

test('the states of the doer and the reviewer once the step has ended', () => {
  const passed = { status: 'done', runId: 'd1', attempts: ['d1'], reviewId: 'r1', reviews: [round(1, true)], output: 'work 1' };
  assert.deepEqual(statesOf(passed), ['Done', 'Passed']);
  assert.deepEqual(statesOf({ ...passed, changed: true }), ['Done', 'Passed']);

  const third = { status: 'failed', runId: 'd3', attempts: ['d1', 'd2', 'd3'], reviewId: 'r3', reviews: [round(1, false), round(2, false), round(3, false)], output: 'work 3', error: { code: 'check_failed' } };
  assert.deepEqual(statesOf(third), ['Done', 'Did not pass']);
  assert.deepEqual(statesOf({ ...third, status: 'done', error: null }), ['Done', 'Did not pass'], 'accepted anyway');
  const noVerdict = { status: 'failed', runId: 'd1', attempts: ['d1'], reviewId: 'r1', output: 'work', error: { code: 'check_failed' } };
  assert.deepEqual(statesOf(noVerdict), ['Done', 'Did not pass']);
  const accepted = { ...noVerdict, status: 'done', error: null, verdict: { runId: 'd1', passed: false, output: 'work' } };
  assert.deepEqual(statesOf(accepted), ['Done', 'Did not pass'], 'accepted anyway');
  assert.deepEqual(statesOf({ ...accepted, output: 'mine' }), ['Done', 'Not started'], 'and then written by hand');

  const down = { status: 'failed', runId: 'd1', attempts: ['d1'], error: { code: 'brain_unavailable' } };
  assert.deepEqual(statesOf(down), ['Failed', 'Not started']);
  assert.deepEqual(statesOf({ ...down, reviewId: 'r1' }), ['Done', 'Failed']);
  assert.deepEqual(statesOf({ ...down, reviewId: 'r1', status: 'done', error: null, output: 'mine' }), ['Done', 'Not started']);
  assert.deepEqual(statesOf({ ...down, runId: 'd2', reviewId: 'r1', reviews: [round(1, false)] }), ['Failed', 'Sent it back']);
  assert.deepEqual(statesOf({ ...down, status: 'stopped', error: null }), ['Stopped', 'Not started']);
  assert.deepEqual(statesOf({ ...down, status: 'stopped', error: null, reviewId: 'r1' }), ['Done', 'Stopped']);
  // A run that could not be saved leaves its step marked as running.
  assert.deepEqual(statesOf({ ...down, status: 'running', error: null, reviewId: 'r1', reviewing: true }, REVIEWED, { status: 'failed' }), ['Done', 'Stopped']);
});

test('work that was changed by hand after its review does not show as passed', () => {
  const step = { status: 'done', runId: 'd1', attempts: ['d1'], reviewId: 'r1', reviews: [round(1, true)], output: 'my own text' };
  assert.deepEqual(statesOf(step), ['Done', 'Not started']);
  // A version from before the step was started again.
  assert.deepEqual(statesOf({ ...step, runId: 'd0', output: 'work 1' }), ['Done', 'Not started']);
});

test('a check shows its verdict only while it is about the output and up to date', () => {
  const state = (over) => statesOf({ runId: 'c1', attempts: ['c1'], ...over }, CHECK)[0];
  assert.equal(state({ status: 'running', inLine: true }), 'In line');
  assert.equal(state({ status: 'running' }), 'Reviewing');
  const passed = { status: 'done', output: 'PASS\nGood', verdict: { runId: 'c1', passed: true, output: 'PASS\nGood' } };
  assert.equal(state(passed), 'Passed');
  assert.equal(state({ ...passed, changed: true }), 'Not started', 'the work it judged has changed');
  assert.equal(state({ ...passed, output: 'PASS, I say' }), 'Not started', 'written by hand');
  assert.equal(state({ ...passed, runId: 'c0' }), 'Not started', 'an older version');
  const failed = { output: 'FAIL', verdict: { runId: 'c1', passed: false, output: 'FAIL' } };
  assert.equal(state({ ...failed, status: 'failed', error: { code: 'check_failed' } }), 'Did not pass');
  assert.equal(state({ ...failed, status: 'done' }), 'Did not pass', 'accepted anyway');
  assert.equal(state({ status: 'pending', runId: null, sentBack: 1, verdict: failed.verdict }), 'Sent it back');
  assert.equal(state({ status: 'pending', runId: null, sentBack: 1, verdict: null }), 'Not started', 'an approval sent the work back');
  assert.equal(state({ status: 'failed', error: { code: 'brain_unavailable' } }), 'Failed');
  assert.equal(state({ status: 'stopped' }), 'Stopped');
});

test('a finished check from before verdicts were kept says nothing about a reviewer', () => {
  const old = (over, run = { status: 'done' }) => roles(CHECK, stepRun({ runId: 'c1', attempts: ['c1'], output: 'PASS', ...over }), AGENT, run);
  assert.equal(old({ status: 'done' }), null);
  assert.equal(old({ status: 'done', output: 'FAIL' }), null);
  assert.equal(old({ status: 'done', changed: true }), null);
  assert.equal(old({ status: 'done', verdict: null })[0].state, 'Not started', 'this version ran it');
  assert.equal(old({ status: 'running' }, { status: 'running' })[0].state, 'Reviewing');
  assert.equal(old({ status: 'pending', runId: null }, { status: 'running' })[0].state, 'Not started');
});

test('the doer of a skill step works with the model of the skill, its reviewer with that of the agent', () => {
  const agent = { ...AGENT, skills: [{ name: 'hook', model: 'claude-code/haiku' }, { name: 'plain', model: 'claude-code/sonnet' }] };
  const models = (name) => roles({ id: 'write', kind: 'skill', name, review: true }, stepRun(), agent, undefined).map((role) => role.model);
  assert.deepEqual(models('hook'), ['haiku', 'opus']);
  assert.deepEqual(models('plain'), ['sonnet', 'opus']);
  assert.deepEqual(models('gone'), ['sonnet', 'opus']);
  assert.equal(doerModel({ kind: 'ask' }, agent), 'claude-code/sonnet');
});

test('the rounds of a step come newest first, with the work that is not shown as its output', () => {
  const step = stepRun({ status: 'done', attempts: ['d1', 'd2'], runId: 'd2', reviews: [round(1, false), round(2, true)], output: 'work 2' });
  assert.deepEqual(rounds(step).list.map(({ number, verdict, notes, work }) => [number, verdict, notes, work]), [
    [2, 'Passed', 'note 2', null],
    [1, 'Sent it back', 'note 1', 'work 1'],
  ]);
  assert.equal(rounds(step).outdated, false);
  const edited = rounds({ ...step, output: 'mine' });
  assert.deepEqual([edited.outdated, edited.list[0].work], [true, 'work 2']);
  const failed = stepRun({ status: 'failed', attempts: ['d1'], runId: 'd1', reviews: [round(1, false, null)] });
  assert.deepEqual(rounds(failed).list.map((item) => [item.verdict, item.work]), [['Did not pass', null]]);
  const again = rounds(stepRun({ status: 'running', attempts: ['d1', 'd2'], runId: 'd2', reviews: [round(1, false)] }));
  assert.deepEqual([again.outdated, again.list[0].verdict, again.list[0].work], [false, 'Sent it back', 'work 1']);
  assert.deepEqual(rounds(stepRun()), { list: [], outdated: false });
});

test('the activity has the events of the doer and the reviewer, in the order they happened', () => {
  const step = stepRun({ status: 'running', runId: 'd2', attempts: ['d1', 'd2'], reviewRuns: ['r1'] });
  const event = (minute, seq = 1, type = 'answer') => ({ seq, type, at: `2027-01-02T00:0${minute}:00.000Z` });
  const events = new Map([['d1', [event(1), event(2, 2, 'compact')]], ['d2', [event(4)]], ['r1', [event(3)]], ['other', [event(1)]]]);
  const shown = describeActivity(REVIEWED, step, events);
  assert.deepEqual(shown.map(({ who, rows }) => [who, rows.map((row) => row.label)]), [
    ['Doer', ['Wrote the answer', 'Shortened its notes to go on']],
    ['Reviewer', ['Wrote the answer']],
    ['Doer', ['Wrote the answer']],
  ]);
  // No two rows share a key, though each agent run counts its own events.
  const keys = shown.flatMap(({ rows }) => rows.map((row) => row.key));
  assert.equal(new Set(keys).size, keys.length);
  // Without a review, only the newest try.
  assert.deepEqual(activityRuns({ kind: 'ask' }, { ...step, reviewRuns: undefined }), [{ runId: 'd2', who: '' }]);
  assert.deepEqual(describeActivity({ kind: 'ask' }, stepRun(), events), []);
});

test('says who works on a reviewed step', () => {
  const step = { id: 'write', status: 'running', runId: 'd1', reviewId: 'r1' };
  assert.deepEqual(whoWorks(REVIEWED, step), { title: 'write: the doer is working', text: 'Working now', live: 'd1' });
  assert.equal(whoWorks(REVIEWED, { ...step, reviews: [round(1, false)] }).title, 'write: the doer is working again, round 2');
  assert.deepEqual(whoWorks(REVIEWED, { ...step, reviewing: true }), { title: 'write: the reviewer is checking it', text: 'Working now', live: 'r1' });
  assert.deepEqual(whoWorks(CHECK, step), { title: 'write: the reviewer is checking it', text: 'Working now', live: 'd1' });
  assert.deepEqual(whoWorks({ kind: 'ask' }, step), { title: 'write', text: 'Working now', live: 'd1' });
  assert.deepEqual(whoWorks({ kind: 'ask' }, { ...step, inLine: true }), { title: 'write', text: 'In line. Starts when its agent is free.' });
  assert.deepEqual(whoWorks(REVIEWED, { ...step, reviewing: true, inLine: true }), { title: 'write', text: 'In line. The reviewer starts when its agent is free.' });
});

test('the news tells when the reviewer starts and when the work is done again', () => {
  const run = (over) => ({ status: 'running', steps: [{ id: 'a', status: 'running', ...over }] });
  const review = run({ reviewing: true });
  const again = run({ reviews: [round(1, false)] });
  assert.deepEqual(stepNews(run({}), review), [['a', 'Step 1, a: The reviewer is checking it']]);
  assert.deepEqual(stepNews(review, again), [['a', 'Step 1, a: The doer is working again, round 2']]);
  assert.deepEqual(stepNews(again, again), []);
});
