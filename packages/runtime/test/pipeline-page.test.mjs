import assert from 'node:assert/strict';
import { readdir, readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { ICONS, STEP_ICONS } from '../src/pipeline/page/icons.js';
import { INPUT, makeLanes, RESULT, usedBy } from '../src/pipeline/page/layout.js';
import { describeEvents, parseProse, shownRuns, stepAtWork, stepNews, stepStatus, WORDS } from '../src/pipeline/page/text.js';

const folder = new URL('../src/pipeline/page/', import.meta.url);
const html = await readFile(new URL('index.html', folder), 'utf8');
const names = (await readdir(folder)).filter((name) => name.endsWith('.js'));
const scripts = new Map(await Promise.all(names.map(async (name) => [name, await readFile(new URL(name, folder), 'utf8')])));

const steps = (...ids) => ids.map((id) => ({ id }));
const plain = (text) => [{ text, kind: 'plain' }];

test('the page has one element for each part', () => {
  for (const id of ['pipelines', 'runs', 'inputs', 'run', 'steps', 'ask', 'step', 'result', 'dock']) {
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
