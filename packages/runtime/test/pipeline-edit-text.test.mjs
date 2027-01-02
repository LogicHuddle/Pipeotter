import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parse } from 'yaml';
import { changeBody, changePipeline, copyName, copyPipeline, newAgent } from '../src/pipeline/edit-text.mjs';

const FLOW = `# My reel maker
name: reel
input:
  topic: What it is about # shown on the page
  tone: How it sounds

steps:
  # Facts come first
  - id: research
    agent: researcher
    stage: Find
    ask: "Facts about {{input.topic}}" # keep it short

  - id: script
    agent: writer
    ask: |
      Write a script.
      Use {{ steps.research.output }} and {{input.topic}}
    files: [research]

  # The last touch
  - id: title
    agent: writer
    stage: Finish
    ask: 'Title for {{steps.script.output}}'
output: "{{steps.title.output}} {{steps.script.output}}"
`;
const step = (id, more = {}) => ({ id, agent: 'writer', kind: 'ask', input: `Do ${id}`, ...more });
const ids = (text) => parse(text).steps.map((item) => item.id);

test('a change leaves every other line as it was', () => {
  const made = changePipeline(FLOW, { type: 'step', id: 'title', step: step('title', { input: 'A new title' }) });
  const before = FLOW.split('\n');
  const after = made.split('\n');
  assert.equal(after.length, before.length);
  assert.deepEqual(after.filter((line, i) => line !== before[i]), ["    ask: 'A new title'"]);
});

test('saving without a change gives back the same file', () => {
  const same = { type: 'step', id: 'script', step: { ...step('script'), input: parse(FLOW).steps[1].ask } };
  assert.equal(changePipeline(FLOW, same), FLOW);
  const [head, tail] = FLOW.split('steps:\n');
  const flat = `${head}steps:\n${tail.replaceAll(/^ {2}/gm, '')}`;
  assert.equal(changePipeline(flat, { type: 'info' }), flat);
  const windows = FLOW.replaceAll('\n', '\r\n');
  assert.equal(changePipeline(windows, { type: 'info' }), windows);
});

test('a new id is used wherever the step was named', () => {
  const made = changePipeline(FLOW, { type: 'step', id: 'research', step: step('facts', { agent: 'researcher' }) });
  const { steps } = parse(made);
  assert.ok(steps[1].ask.includes('{{ steps.facts.output }}'));
  assert.deepEqual(steps[1].files, ['facts']);
  assert.equal(made.includes('research.'), false);
  assert.ok(made.includes('# Facts come first'));
});

test('inputs can be renamed, swapped, added and removed', () => {
  const swapped = changePipeline(FLOW, { type: 'info', input: [{ name: 'tone', label: 'Was topic', was: 'topic' }, { name: 'topic', label: 'Was tone', was: 'tone' }, { name: 'length', label: '30' }] });
  assert.deepEqual(parse(swapped).input, { tone: 'Was topic', topic: 'Was tone', length: '30' });
  assert.equal(parse(swapped).steps[0].ask, 'Facts about {{input.tone}}');
  assert.ok(swapped.includes('# shown on the page'));
  const none = changePipeline(FLOW, { type: 'info', input: [], description: 'New', output: '' });
  assert.deepEqual(Object.keys(parse(none)), ['name', 'steps', 'description']);
  const back = changePipeline(none, { type: 'info', input: [{ name: 'topic', label: 'Topic' }] });
  assert.deepEqual(Object.keys(parse(back)), ['name', 'input', 'steps', 'description']);
  assert.throws(() => changePipeline(FLOW, { type: 'info', input: [{ name: 'a', label: '' }, { name: 'a', label: '' }] }), { code: 'not_valid' });
});

test('steps are added, moved, copied and removed, and stages stay whole', () => {
  const end = changePipeline(FLOW, { type: 'step', id: null, step: step('last', { icon: 'eye' }) });
  assert.deepEqual(ids(end), ['research', 'script', 'title', 'last']);
  assert.equal(parse(end).steps[3].icon, 'eye');
  assert.deepEqual(ids(changePipeline(FLOW, { type: 'step', id: null, after: null, step: step('first') })), ['first', 'research', 'script', 'title']);

  const moved = changePipeline(FLOW, { type: 'step', id: 'research', after: 'script', step: step('research', { stage: 'Find' }) });
  assert.deepEqual(parse(moved).steps.map((item) => [item.id, item.stage]), [['script', 'Find'], ['research', undefined], ['title', 'Finish']]);
  assert.ok(moved.includes('# The last touch'));

  const removed = changePipeline(FLOW, { type: 'remove-step', id: 'research' });
  assert.deepEqual(parse(removed).steps.map((item) => [item.id, item.stage]), [['script', 'Find'], ['title', 'Finish']]);

  const copied = changePipeline(FLOW, { type: 'copy-step', id: 'title' });
  assert.deepEqual(parse(copied).steps.slice(2).map((item) => [item.id, item.stage]), [['title', 'Finish'], ['title-2', undefined]]);
  assert.throws(() => changePipeline(FLOW, { type: 'remove-step', id: 'nope' }), { code: 'unknown_step' });
});

test('the work of a step can change its kind, and any text survives', () => {
  const skill = changePipeline(FLOW, { type: 'step', id: 'script', step: step('script', { kind: 'skill', name: 'hook', input: 'Line one\n\n  two: "x" # no comment\n' }) });
  const made = parse(skill).steps[1];
  assert.deepEqual([made.skill, made.task, 'ask' in made], ['hook', 'Line one\n\n  two: "x" # no comment\n', false]);
  const flow = parse(changePipeline(FLOW, { type: 'step', id: 'script', step: step('script', { kind: 'workflow', name: 'video', input: { text: '{{steps.research.output}}', n: 2 } }) }));
  assert.deepEqual(flow.steps[1].input, { text: '{{steps.research.output}}', n: 2 });
  for (const input of ['{{input.topic}}', '- x', 'yes', '12', 'a: b', '# x', "it's \"so\"", ' led by space', 'end \n', '\n\nx', 'é 🦦']) {
    assert.equal(parse(changePipeline(FLOW, { type: 'step', id: 'title', step: step('title', { input }) })).steps[2].ask, input);
  }
});

test('files with shared parts are left alone', () => {
  const shared = FLOW.replace('agent: researcher', 'agent: &who writer').replace('agent: writer', 'agent: *who');
  assert.throws(() => changePipeline(shared, { type: 'info' }), { code: 'edit_by_hand' });
});

test('a copy gets a free name', () => {
  assert.equal(copyName('reel', ['reel', 'reel-2']), 'reel-3');
  assert.equal(copyName('reel-2', ['reel-2']), 'reel-3');
  assert.equal(copyName('a'.repeat(64), []).length, 64);
  assert.ok(copyPipeline(FLOW, 'other').startsWith('# My reel maker\nname: other\n'));
});

test('a copy may use no tool without asking and has no schedule; all else stays', () => {
  const schedule = `schedule:
  - cron: "0 9 * * *" # every day
    input:
      topic: |
        Otters
        and more
`;
  const end = '\n# That is all\n';
  const own = FLOW.replace('name: reel', 'name: other');
  for (const allow of ['allow: [send] # it is safe\n', 'allow:\n  - send\n  - post # both\n', 'allow:\n- send\n']) {
    assert.equal(copyPipeline(allow + FLOW + schedule + end, 'other'), own + end);
    assert.equal(copyPipeline(FLOW + schedule + allow + end, 'other'), own + end);
  }
  assert.equal(copyPipeline(`# Mine\nallow: [send]\n${FLOW}`, 'other'), `# Mine\n${own}`);
  assert.equal(copyPipeline((FLOW + schedule).replaceAll('\n', '\r\n'), 'other'), own.replaceAll('\n', '\r\n'));
  assert.deepEqual(parse(copyPipeline('{ name: reel, allow: [send], steps: [], schedule: [] }', 'other')), { name: 'other', steps: [] });
});

const BY_ITSELF = `${FLOW}# Only what is safe to do twice
allow: [send] # it is safe
# Times
schedule:
  - cron: "0 9 * * 1-5" # before work
    timezone: Asia/Kolkata
    input:
      topic: Otters # the usual
      tone: Warm
  # And once a week
  - cron: "0 9 * * 6"
    input: { topic: Seals, tone: Calm }
`;

test('edits keep allow, the schedule and their comments', () => {
  const [, kept] = BY_ITSELF.split('# Only what');
  const changes = [
    { type: 'info', description: 'New', output: '{{steps.script.output}}' },
    { type: 'step', id: 'title', step: step('title', { input: 'A new title' }) },
    { type: 'step', id: 'script', step: step('text') },
    { type: 'step', id: null, step: step('last') },
    { type: 'copy-step', id: 'title' },
    { type: 'remove-step', id: 'research' },
  ];
  for (const change of changes) assert.ok(changePipeline(BY_ITSELF, change).includes(`# Only what${kept}`), change.type);
});

test('the schedule follows when an input is renamed or removed', () => {
  const change = (...input) => changePipeline(BY_ITSELF, { type: 'info', input });
  const topic = { name: 'topic', label: 'Topic', was: 'topic' };
  const tone = { name: 'tone', label: 'Tone', was: 'tone' };
  const scheduled = (text) => parse(text).schedule.map((entry) => entry.input);

  const renamed = change({ ...topic, name: 'animal' }, tone);
  assert.deepEqual(scheduled(renamed), [{ animal: 'Otters', tone: 'Warm' }, { animal: 'Seals', tone: 'Calm' }]);
  for (const line of ['allow: [send] # it is safe', '# before work', '      animal: Otters # the usual', '  # And once a week']) assert.ok(renamed.includes(line), line);
  assert.deepEqual(scheduled(change({ ...topic, name: 'tone' }, { ...tone, name: 'topic' }))[0], { tone: 'Otters', topic: 'Warm' });

  assert.deepEqual(scheduled(change(tone)), [{ tone: 'Warm' }, { tone: 'Calm' }]);
  assert.deepEqual(scheduled(change()), [undefined, undefined]);
  // Taken out and added again under the same name.
  assert.deepEqual(scheduled(change({ name: 'topic', label: 'Topic' }, tone))[0], { topic: 'Otters', tone: 'Warm' });
});

test('a new input that the schedule has no text for is refused in plain words', () => {
  const input = [...['topic', 'tone'].map((name) => ({ name, label: name, was: name })), { name: 'length', label: 'How long' }];
  assert.throws(() => changePipeline(BY_ITSELF, { type: 'info', input }), {
    code: 'not_valid',
    message: 'the schedule has no text for the new input "length". Add the input in the pipeline file instead, with its text for every time of the schedule',
  });
  assert.equal(parse(changePipeline(FLOW, { type: 'info', input })).input.length, 'How long');
});

test('agent text changes below the settings only', () => {
  const settings = '---\nformat: 1 # keep\nname: x\n---\n';
  assert.equal(changeBody(`${settings}\n# Old\n`, '\nNew\n---\nmore'), `${settings}New\n---\nmore\n`);
  assert.equal(changeBody(settings.replaceAll('\n', '\r\n') + 'Old', 'a\nb'), (`${settings}a\nb\n`).replaceAll('\n', '\r\n'));
  assert.throws(() => changeBody('no settings', 'x'), { code: 'edit_by_hand' });
});

const GROUP = `name: reel
steps:
  - id: a
    agent: writer
    ask: A
  - id: b
    agent: writer
    beside: true
    ask: B
  - id: c
    agent: writer
    check: "{{steps.a.output}}"
    back_to: a
    tries: 2
`;

test('steps that run together stay together', () => {
  const shape = (text) => parse(text).steps.map((item) => (item.beside ? `+${item.id}` : item.id)).join(' ');
  assert.equal(shape(changePipeline(GROUP, { type: 'step', id: null, after: 'a', step: step('new') })), 'a +b new c');
  assert.equal(shape(changePipeline(GROUP, { type: 'step', id: null, after: 'a', step: step('new', { beside: true }) })), 'a +new +b c');
  assert.equal(shape(changePipeline(GROUP, { type: 'remove-step', id: 'a' })), 'b c');
  assert.equal(shape(changePipeline(GROUP, { type: 'copy-step', id: 'a' })), 'a +b a-2 c');
  assert.equal(shape(changePipeline(GROUP, { type: 'copy-step', id: 'b' })), 'a +b +b-2 c');
});

test('checks and approvals are written, renamed and turned back into other steps', () => {
  const renamed = parse(changePipeline(GROUP, { type: 'step', id: 'a', step: step('first') }));
  assert.equal(renamed.steps[2].back_to, 'first');
  const check = { id: 'c', agent: 'writer', kind: 'check', input: 'Good?', backTo: '', tries: 2 };
  assert.deepEqual(parse(changePipeline(GROUP, { type: 'step', id: 'c', step: check })).steps[2], { id: 'c', agent: 'writer', check: 'Good?' });
  const approve = changePipeline(GROUP, { type: 'step', id: 'c', step: { ...check, kind: 'approve', agent: '', backTo: 'a' } });
  assert.deepEqual(parse(approve).steps[2], { id: 'c', approve: 'Good?', back_to: 'a' });
  const ask = changePipeline(approve, { type: 'step', id: 'c', step: step('c', { mayAsk: true, backTo: 'a' }) });
  assert.deepEqual(parse(ask).steps[2], { id: 'c', agent: 'writer', ask: 'Do c', may_ask: true });
});

test('a review is switched on and off, and everything else stays', () => {
  const ask = { agent: 'researcher', input: 'Facts about {{input.topic}}', stage: 'Find' };
  const on = changePipeline(FLOW, { type: 'step', id: 'research', step: step('research', { ...ask, review: true }) });
  assert.equal(parse(on).steps[0].review, true);
  assert.deepEqual(on.split('\n').filter((line) => !/review/.test(line)), FLOW.split('\n'));
  assert.equal(changePipeline(on, { type: 'step', id: 'research', step: step('research', ask) }), on, 'not named, it stays');
  assert.equal(changePipeline(on, { type: 'step', id: 'research', step: step('research', { ...ask, review: false }) }), FLOW);
  const shape = (more) => parse(changePipeline(on, { type: 'step', id: 'research', step: step('research', { ...ask, review: true, ...more }) })).steps[0].review;
  assert.equal(shape({ kind: 'skill', name: 'hook' }), true);
  for (const kind of ['check', 'approve', 'workflow']) assert.equal(shape({ kind, name: 'x' }), undefined, kind);
});

test('a new agent does and reviews its work with Opus', () => {
  const [, settings] = newAgent('editor', 'You edit.').split('---\n');
  assert.deepEqual(parse(settings).brains, { maker: 'claude-code/opus', checker: 'claude-code/opus', fast: 'claude-code/haiku' });
});
