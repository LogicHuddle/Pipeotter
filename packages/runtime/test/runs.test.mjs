import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { QueueFullError } from '../src/errors.mjs';
import { openStore } from '../src/store/db.mjs';
import { createRuns, readRuns } from '../src/store/runs.mjs';

const log = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

const API_KEYS = [
  'chatId',
  'createdAt',
  'error',
  'folder',
  'id',
  'input',
  'kind',
  'name',
  'output',
  'schedule',
  'source',
  'status',
  'updatedAt',
  'usage',
  'waiting',
];

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-runs-'));
  return path.join(dir, 'store.sqlite');
}

/**
 * @param {() => unknown} fn
 * @param {string} label
 */
async function until(fn, label) {
  const start = Date.now();
  while (Date.now() - start < 2000) {
    const value = fn();
    if (value) return value;
    await new Promise((resolve) => setImmediate(resolve));
  }
  throw new Error(`timed out waiting for ${label}`);
}

test('runs respects concurrency and FIFO', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());

  /** @type {{ id: string, resolve: (value: unknown) => void }[]} */
  const deferred = [];
  /** @type {{ id: string, kind: string, name: string | null, input: object, status: string, chatId: string | null }[]} */
  const started = [];
  /** @type {{ id: string, status: string, keys: string[] }[]} */
  const updates = [];

  const runs = createRuns({
    store,
    concurrency: 2,
    maxQueue: 20,
    log,
    execute(run) {
      started.push({
        id: run.id,
        kind: run.kind,
        name: run.name,
        input: run.input,
        status: run.status,
        chatId: run.chatId,
      });
      return new Promise((resolve) => {
        deferred.push({ id: run.id, resolve });
      });
    },
  });

  runs.on('update', (run) => {
    updates.push({ id: run.id, status: run.status, keys: Object.keys(run).sort() });
  });

  const a = runs.submit({ kind: 'skill', name: 'a', input: { text: '1' }, source: 'api' });
  const b = runs.submit({ kind: 'skill', name: 'b', input: { text: '2' }, source: 'api' });
  const c = runs.submit({
    kind: 'workflow',
    name: 'c',
    input: { n: 3 },
    chatId: 'chat-1',
    source: 'chat',
  });

  await until(() => started.length >= 2, 'two runs to start');

  assert.deepEqual(
    [a, b, c].map(({ id }) => runs.get(id).status),
    ['running', 'running', 'queued'],
  );
  assert.deepEqual(started.map((run) => run.id), [a.id, b.id]);
  assert.equal(started[0].status, 'running');
  assert.equal(started[0].kind, 'skill');
  assert.equal(started[0].name, 'a');
  assert.deepEqual(started[0].input, { text: '1' });
  assert.equal(started[0].chatId, null);
  assert.equal(runs.get(a.id).output, null);
  assert.equal(runs.get(a.id).error, null);
  assert.equal(runs.get(a.id).waiting, null);
  assert.deepEqual(runs.list().map((run) => run.id), [c.id, b.id, a.id]);
  assert.deepEqual(runs.list({ limit: 2 }).map((run) => run.id), [c.id, b.id]);
  assert.ok(updates.some((update) => update.id === a.id && update.status === 'running'));
  assert.ok(updates.some((update) => update.id === c.id && update.status === 'queued'));
  for (const update of updates) {
    assert.deepEqual(update.keys, API_KEYS);
  }

  deferred[0].resolve({ status: 'done', output: { answer: 'ok' }, error: null });

  await until(() => runs.get(c.id).status === 'running', 'third run to start');

  assert.deepEqual(started.map((run) => run.id), [a.id, b.id, c.id]);
  assert.equal(started[2].kind, 'workflow');
  assert.equal(started[2].name, 'c');
  assert.deepEqual(started[2].input, { n: 3 });
  assert.equal(started[2].chatId, 'chat-1');
  assert.equal(runs.get(a.id).status, 'done');
  assert.deepEqual(runs.get(a.id).output, { answer: 'ok' });
  assert.equal(runs.get(a.id).error, null);
  assert.equal(runs.get(b.id).status, 'running');
  assert.deepEqual(runs.list().map((run) => run.id), [c.id, b.id, a.id]);
  assert.equal(runs.get('missing'), null);
});

test('queue full throws QueueFullError', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());

  /** @type {{ id: string, resolve: (value: unknown) => void }[]} */
  const deferred = [];
  const runs = createRuns({
    store,
    concurrency: 2,
    maxQueue: 1,
    log,
    execute(run) {
      return new Promise((resolve) => {
        deferred.push({ id: run.id, resolve });
      });
    },
  });

  const first = runs.submit({ kind: 'auto', source: 'api' });
  const second = runs.submit({ kind: 'skill', name: 'kept', source: 'api' });
  const third = runs.submit({ kind: 'workflow', name: 'queued-one', input: { ok: true }, source: 'api' });

  assert.deepEqual(
    [first, second, third].map(({ id }) => runs.get(id).status),
    ['running', 'running', 'queued'],
  );
  assert.equal(runs.get(first.id).name, null);
  assert.deepEqual(runs.get(first.id).input, {});
  assert.equal(runs.get(first.id).chatId, null);

  assert.throws(
    () => runs.submit({ kind: 'auto', name: 'dropped', source: 'api' }),
    (err) => {
      assert.ok(err instanceof QueueFullError);
      assert.equal(err.code, 'queue_full');
      return true;
    },
  );

  assert.equal(runs.list().length, 3);
  assert.equal(runs.list().filter((run) => run.status === 'queued').length, 1);
  assert.equal(runs.list().some((run) => run.name === 'dropped'), false);
  assert.equal(runs.get(third.id).status, 'queued');

  const running = deferred.find((item) => item.id === first.id);
  running.resolve({ status: 'done', output: null, error: null });

  await until(() => runs.get(third.id).status === 'running', 'queued run to start');
  assert.equal(runs.list().filter((run) => run.status === 'queued').length, 0);

  const fourth = runs.submit({ kind: 'chat', name: 'after', source: 'api' });
  assert.equal(runs.get(fourth.id).status, 'queued');
  assert.equal(runs.list().length, 4);
});

test('waitFor sets waiting; answer resumes', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());

  /** @type {unknown} */
  let got;
  /** @type {object[]} */
  const emitted = [];
  /** @type {string[]} */
  const statuses = [];

  const runs = createRuns({
    store,
    concurrency: 1,
    maxQueue: 5,
    log,
    async execute(_run, ctl) {
      ctl.setSession('maker-1');
      ctl.saveCaps({ iterations: 2, tokens: 30, costUsd: 0.5, elapsedMs: 40 });
      ctl.emit({ type: 'thinking', role: 'maker', text: 'looking' });
      const answer = await ctl.waitFor({
        kind: 'signoff',
        question: 'Run write-note?',
        payload: { tool: 'write-note', args: { text: 'hi' } },
      });
      got = answer;
      return { status: 'done', output: { answer }, error: null };
    },
  });

  runs.on('emit', (event) => emitted.push(event));
  runs.on('update', (run) => statuses.push(run.status));

  const { id } = runs.submit({
    kind: 'workflow',
    name: 'note-day',
    input: { text: 'hi' },
    chatId: 'c1',
    source: 'chat',
  });

  await until(() => runs.get(id).status === 'waiting', 'waiting status');

  const waiting = runs.get(id);
  assert.equal(waiting.kind, 'workflow');
  assert.equal(waiting.name, 'note-day');
  assert.equal(waiting.chatId, 'c1');
  assert.deepEqual(waiting.input, { text: 'hi' });
  assert.deepEqual(waiting.waiting, {
    kind: 'signoff',
    question: 'Run write-note?',
    payload: { tool: 'write-note', args: { text: 'hi' } },
  });
  assert.equal(waiting.output, null);
  assert.equal(waiting.error, null);
  assert.equal(typeof waiting.createdAt, 'string');
  assert.equal(typeof waiting.updatedAt, 'string');
  assert.ok(statuses.includes('waiting'));
  assert.deepEqual(emitted, [{ type: 'thinking', role: 'maker', text: 'looking' }]);

  const row = store.db.prepare('SELECT session, caps FROM runs WHERE id = ?').get(id);
  assert.equal(row.session, 'maker-1');
  assert.deepEqual(JSON.parse(row.caps), {
    iterations: 2,
    tokens: 30,
    costUsd: 0.5,
    elapsedMs: 40,
  });

  const held = runs.submit({ kind: 'skill', name: 'held', source: 'api' });
  await until(() => runs.get(held.id).status === 'waiting', 'held run to start while the first waits');

  runs.answer(id, 'signed');

  await until(() => runs.get(id).status === 'done', 'run to finish');
  assert.equal(got, 'signed');
  assert.equal(runs.get(id).waiting, null);
  assert.deepEqual(runs.get(id).output, { answer: 'signed' });
  assert.equal(runs.get(id).error, null);
  assert.equal(runs.get(held.id).status, 'waiting');
});

test('answer on non-waiting throws not_waiting', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());

  const runs = createRuns({
    store,
    concurrency: 1,
    maxQueue: 5,
    log,
    execute() {
      return new Promise(() => {});
    },
  });

  const running = runs.submit({ kind: 'skill', name: 'running', source: 'api' });
  await until(() => runs.get(running.id).status === 'running', 'running status');

  assert.throws(
    () => runs.answer(running.id, 'signed'),
    (err) => err instanceof Error && err.message === 'not_waiting',
  );
  assert.throws(
    () => runs.answer('missing', 'x'),
    (err) => err instanceof Error && err.message === 'not_waiting',
  );

  const queued = runs.submit({ kind: 'skill', name: 'queued', source: 'api' });
  assert.equal(runs.get(queued.id).status, 'queued');
  assert.throws(
    () => runs.answer(queued.id, 'nope'),
    (err) => err instanceof Error && err.message === 'not_waiting',
  );

  assert.equal(runs.get(running.id).status, 'running');
  assert.equal(runs.get(queued.id).status, 'queued');
});

test('resumeAll requeues running and waiting in seq order', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());

  const now = '2026-12-08T10:00:00.000Z';
  const insert = store.db.prepare(`
    INSERT INTO runs (
      id, seq, kind, name, input, chat_id, status, waiting, output, error, caps, session, created_at, updated_at
    ) VALUES (?, ?, 'skill', ?, '{}', NULL, ?, ?, NULL, NULL, ?, ?, ?, ?)
  `);
  insert.run(
    'r1',
    1,
    'first',
    'waiting',
    JSON.stringify({ kind: 'signoff', question: 'Q?', payload: { tool: 'write-note' } }),
    null,
    null,
    now,
    now,
  );
  insert.run(
    'r2',
    2,
    'second',
    'running',
    null,
    JSON.stringify({ iterations: 4, tokens: 9, costUsd: 1, elapsedMs: 20 }),
    'sess-2',
    now,
    now,
  );
  insert.run('r3', 3, 'third', 'queued', null, null, null, now, now);
  insert.run('r4', 4, 'done-one', 'done', null, null, null, now, now);
  insert.run('r5', 5, 'paused-one', 'paused', null, null, null, now, now);
  insert.run(
    'r6',
    6,
    'failed-one',
    'failed',
    null,
    null,
    null,
    now,
    now,
  );

  /** @type {string[]} */
  const started = [];
  /** @type {Map<string, { status: string, waiting: unknown, caps: unknown, session: string | null }>} */
  const seen = new Map();

  const runs = createRuns({
    store,
    concurrency: 10,
    maxQueue: 20,
    log,
    execute(run) {
      started.push(run.id);
      seen.set(run.id, {
        status: run.status,
        waiting: run.waiting,
        caps: run.caps,
        session: run.session,
      });
      return new Promise(() => {});
    },
  });

  assert.deepEqual(started, []);
  runs.resumeAll();
  await until(() => started.length === 3, 'three resumed runs');

  assert.deepEqual(started, ['r1', 'r2', 'r3']);
  assert.equal(seen.get('r1').status, 'running');
  assert.equal(seen.get('r1').waiting, null);
  assert.equal(seen.get('r1').caps, null);
  assert.equal(seen.get('r1').session, null);
  assert.equal(seen.get('r2').status, 'running');
  assert.equal(seen.get('r2').waiting, null);
  assert.deepEqual(seen.get('r2').caps, {
    iterations: 4,
    tokens: 9,
    costUsd: 1,
    elapsedMs: 20,
  });
  assert.equal(seen.get('r2').session, 'sess-2');
  assert.equal(runs.get('r1').status, 'running');
  assert.equal(runs.get('r1').waiting, null);
  assert.equal('caps' in runs.get('r2'), false);
  assert.equal('session' in runs.get('r2'), false);
  assert.equal(runs.get('r4').status, 'done');
  assert.equal(runs.get('r5').status, 'paused');
  assert.equal(runs.get('r6').status, 'failed');

  const seqs = store.db.prepare('SELECT id, seq, status FROM runs ORDER BY seq').all();
  assert.deepEqual(
    seqs.map((row) => [row.id, row.seq, row.status]),
    [
      ['r1', 1, 'running'],
      ['r2', 2, 'running'],
      ['r3', 3, 'running'],
      ['r4', 4, 'done'],
      ['r5', 5, 'paused'],
      ['r6', 6, 'failed'],
    ],
  );
});

test('execute throw is stored as failed internal', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());

  const runs = createRuns({
    store,
    concurrency: 1,
    maxQueue: 5,
    log,
    execute(run) {
      if (run.name === 'sync') throw new Error('sync-boom');
      if (run.name === 'async') return Promise.reject(new Error('async-boom'));
      return new Promise(() => {});
    },
  });

  const sync = runs.submit({ kind: 'skill', name: 'sync', source: 'api' });
  await until(() => runs.get(sync.id).status === 'failed', 'sync failure');
  assert.deepEqual(runs.get(sync.id).error, { code: 'internal', message: 'sync-boom' });
  assert.equal(runs.get(sync.id).output, null);

  const asyncRun = runs.submit({ kind: 'skill', name: 'async', source: 'api' });
  await until(() => runs.get(asyncRun.id).status === 'failed', 'async failure');
  assert.deepEqual(runs.get(asyncRun.id).error, { code: 'internal', message: 'async-boom' });

  const held = runs.submit({ kind: 'skill', name: 'held', source: 'api' });
  await until(() => runs.get(held.id).status === 'running', 'next run after failures');
});

test('submit requires a valid source', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const runs = createRuns({
    store,
    concurrency: 1,
    maxQueue: 5,
    log,
    execute() {
      return new Promise(() => {});
    },
  });
  for (const source of [undefined, null, '', 'jobs', 'web', 'CHAT']) {
    assert.throws(
      () => runs.submit({ kind: 'auto', source }),
      (err) => err instanceof TypeError && err.message === 'invalid source',
    );
  }
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM runs').get().n, 0);
  for (const source of ['chat', 'api', 'cli', 'mcp', 'schedule']) {
    const { id } = runs.submit({ kind: 'auto', source });
    assert.equal(runs.get(id).source, source);
  }
});

test('api run has usage, folder, source', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  /** @type {Map<string, (value: unknown) => void>} */
  const finish = new Map();
  const runs = createRuns({
    store,
    concurrency: 5,
    maxQueue: 5,
    log,
    execute(run, ctl) {
      if (run.name === 'measured') {
        ctl.saveCaps({ iterations: 3, tokens: 1200, costUsd: 0.25, elapsedMs: 900 });
      }
      return new Promise((resolve) => finish.set(run.id, resolve));
    },
  });

  const chat = runs.submit({ kind: 'auto', chatId: 'chat-9', source: 'chat' });
  const job = runs.submit({ kind: 'workflow', name: 'measured', source: 'schedule', schedule: 'nightly' });
  await until(() => finish.size === 2, 'both runs to start');

  const chatRun = runs.get(chat.id);
  assert.equal(chatRun.source, 'chat');
  assert.equal(chatRun.schedule, null);
  assert.equal(chatRun.folder, 'chats/chat-9');
  assert.deepEqual(chatRun.usage, { costUsd: 0, tokens: 0, steps: 0, elapsedMs: 0 });

  const jobRun = runs.get(job.id);
  assert.equal(jobRun.source, 'schedule');
  assert.equal(jobRun.schedule, 'nightly');
  assert.equal(jobRun.folder, `jobs/${job.id}`);
  assert.deepEqual(jobRun.usage, { costUsd: 0.25, tokens: 1200, steps: 3, elapsedMs: 900 });
  assert.equal('caps' in jobRun, false);
});

test('list source=jobs excludes chat runs', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const runs = createRuns({
    store,
    concurrency: 1,
    maxQueue: 20,
    log,
    execute() {
      return new Promise(() => {});
    },
  });
  const a = runs.submit({ kind: 'auto', chatId: 'c', source: 'chat' });
  const b = runs.submit({ kind: 'auto', source: 'api' });
  const c = runs.submit({ kind: 'workflow', name: 'w', source: 'schedule' });
  const d = runs.submit({ kind: 'auto', chatId: 'c', source: 'chat' });
  const e = runs.submit({ kind: 'workflow', name: 'w', source: 'cli' });

  assert.deepEqual(runs.list({ source: 'jobs' }).map((run) => run.id), [e.id, c.id, b.id]);
  assert.deepEqual(runs.list({ source: 'jobs', limit: 2 }).map((run) => run.id), [e.id, c.id]);
  assert.deepEqual(runs.list({ source: 'chat' }).map((run) => run.id), [d.id, a.id]);
  assert.deepEqual(runs.list({ source: 'schedule' }).map((run) => run.id), [c.id]);
  assert.deepEqual(runs.list().map((run) => run.id), [e.id, d.id, c.id, b.id, a.id]);
});

test('waiting runs do not block new runs', async (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  /** @type {Map<string, unknown>} */
  const answers = new Map();
  const runs = createRuns({
    store,
    concurrency: 2,
    maxQueue: 20,
    log,
    async execute(run, ctl) {
      if (run.name === 'asks') {
        const value = await ctl.waitFor({ kind: 'question', question: 'Which?' });
        answers.set(run.id, value);
        return { status: 'done', output: { value } };
      }
      return new Promise(() => {});
    },
  });

  const first = runs.submit({ kind: 'workflow', name: 'asks', source: 'api' });
  const second = runs.submit({ kind: 'workflow', name: 'asks', source: 'api' });
  await until(
    () => runs.get(first.id).status === 'waiting' && runs.get(second.id).status === 'waiting',
    'two runs waiting',
  );

  const third = runs.submit({ kind: 'workflow', name: 'busy', source: 'api' });
  await until(() => runs.get(third.id).status === 'running', 'third run to start');

  const fourth = runs.submit({ kind: 'workflow', name: 'busy', source: 'api' });
  await until(() => runs.get(fourth.id).status === 'running', 'fourth run to start');
  const fifth = runs.submit({ kind: 'workflow', name: 'busy', source: 'api' });
  assert.equal(runs.get(fifth.id).status, 'queued');

  runs.answer(first.id, 'left');
  await until(() => runs.get(first.id).status === 'done', 'answered run to finish');
  assert.equal(answers.get(first.id), 'left');
  assert.equal(runs.get(fifth.id).status, 'queued');
});

test('readRuns reads rows without a queue and filters by source', async (t) => {
  const dbPath = tempDb();
  const store = openStore(dbPath);
  t.after(() => store.close());
  const runs = createRuns({
    store,
    concurrency: 1,
    maxQueue: 20,
    log,
    execute() {
      return new Promise(() => {});
    },
  });
  const a = runs.submit({ kind: 'auto', chatId: 'c', source: 'chat' });
  const b = runs.submit({ kind: 'workflow', name: 'w', source: 'cli' });
  const c = runs.submit({ kind: 'workflow', name: 'w', source: 'schedule', schedule: 'nightly' });

  const reader = readRuns(store);
  assert.deepEqual(reader.list().map((run) => run.id), [c.id, b.id, a.id]);
  assert.deepEqual(reader.list({ source: 'jobs' }).map((run) => run.id), [c.id, b.id]);
  assert.deepEqual(reader.list({ source: 'jobs', limit: 1 }).map((run) => run.id), [c.id]);
  assert.deepEqual(reader.list({ source: 'chat' }).map((run) => run.id), [a.id]);
  assert.deepEqual(reader.get(c.id), runs.get(c.id));
  assert.equal(reader.get('nope'), null);
  assert.deepEqual(Object.keys(reader).sort(), ['get', 'list']);
});

test('submit uses a caller-chosen UUID, otherwise makes one', (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const runs = createRuns({
    store,
    concurrency: 0,
    maxQueue: 20,
    log,
    execute: () => ({ status: 'done' }),
  });
  const id = '3f2b8c1e-9d4a-4e6b-8a21-5c7d9e0f1a2b';

  assert.deepEqual(runs.submit({ id, kind: 'skill', source: 'api' }), { id });
  assert.equal(runs.get(id).id, id);
  assert.equal(runs.get(id).folder, `jobs/${id}`);

  const other = runs.submit({ kind: 'skill', source: 'api' });
  assert.match(other.id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  assert.notEqual(other.id, id);
});

test('submit rejects an id that is not a UUID and stores nothing', (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const runs = createRuns({
    store,
    concurrency: 0,
    maxQueue: 20,
    log,
    execute: () => ({ status: 'done' }),
  });
  const uuid = '3f2b8c1e-9d4a-4e6b-8a21-5c7d9e0f1a2b';

  for (const id of ['../x', '', null, 7, `${uuid}/..`, `../${uuid}`, `${uuid}\n`, [uuid]]) {
    assert.throws(
      () => runs.submit({ id, kind: 'skill', source: 'api' }),
      { name: 'TypeError', message: 'invalid id' },
      JSON.stringify(id),
    );
  }
  assert.deepEqual(runs.list(), []);
});

test('pipeline is a run source and counts as a job', (t) => {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const runs = createRuns({
    store,
    concurrency: 0,
    maxQueue: 20,
    log,
    execute: () => ({ status: 'done' }),
  });

  const { id } = runs.submit({ kind: 'skill', source: 'pipeline' });

  assert.equal(runs.get(id).source, 'pipeline');
  assert.deepEqual(runs.list({ source: 'jobs' }).map((run) => run.id), [id]);
  assert.deepEqual(runs.list({ source: 'pipeline' }).map((run) => run.id), [id]);
});

test('a stopped queue leaves the store alone, and the next one picks the run up', async (t) => {
  const file = tempDb();
  const store = openStore(file);
  /** @type {import('../src/store/runs.mjs').RunCtl | undefined} */
  let ctl;
  /** @type {Array<{ resolve: Function, reject: Function }>} */
  const ends = [];
  const seen = [];
  const errors = [];
  const runs = createRuns({
    store,
    concurrency: 2,
    maxQueue: 20,
    log: { ...log, error: (msg) => errors.push(msg) },
    execute(_run, given) {
      ctl = given;
      return new Promise((resolve, reject) => ends.push({ resolve, reject }));
    },
  });
  const first = runs.submit({ kind: 'skill', name: 'a', source: 'api' }).id;
  const second = runs.submit({ kind: 'skill', name: 'b', source: 'api' }).id;
  runs.on('update', () => seen.push('update'));
  runs.on('emit', () => seen.push('emit'));

  runs.stop();
  store.close();

  assert.equal(ctl.signal.aborted, true);
  ctl.saveCaps({ costUsd: 1 });
  ctl.setSession('s');
  ctl.emit({ type: 'answer' });
  const asked = ctl.waitFor({ kind: 'input', question: 'q' });
  ends[0].resolve({ status: 'done' });
  ends[1].reject(new Error('too late'));
  // A rejection nobody handles would fail this test.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(await Promise.race([asked, 'unanswered']), 'unanswered');
  assert.deepEqual(seen, []);
  assert.deepEqual(errors, []);

  const again = openStore(file);
  t.after(() => again.close());
  const started = [];
  const next = createRuns({
    store: again,
    concurrency: 2,
    maxQueue: 20,
    log,
    execute(run) {
      started.push(run.id);
      return { status: 'done' };
    },
  });
  next.resumeAll();
  await until(() => next.get(second).status === 'done', 'the second run');
  assert.deepEqual(started, [first, second]);
});
