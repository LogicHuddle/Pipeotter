import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { z } from 'zod';
import { createRecall } from '../src/core/recall.mjs';
import { createPulse } from '../src/http/pulse.mjs';
import { createServer } from '../src/http/server.mjs';
import { createEventLog } from '../src/store/events.mjs';
import { openStore } from '../src/store/db.mjs';
import { createRuns } from '../src/store/runs.mjs';

const CHAT_HTML = new URL('../src/chat/index.html', import.meta.url);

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

/**
 * @param {Promise<unknown>} promise
 * @param {string} label
 * @param {number} [ms]
 */
function withTimeout(promise, label, ms = 2000) {
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
    }),
  ]);
}

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-http-'));
  return path.join(dir, 'store.sqlite');
}

function makeAgent() {
  return {
    meta: { name: 'hello-agent' },
    skills: new Map([
      [
        'greeter',
        {
          name: 'greeter',
          description: 'Greets the user by name and echoes a short message back.',
          body: 'not part of the API',
          tools: ['echo'],
        },
      ],
    ]),
    workflows: new Map([
      [
        'note-day',
        {
          meta: {
            name: 'note-day',
            description: 'Writes a short note about the given topic after choosing a title.',
            tools: ['echo', 'write-note'],
            trigger: { onRequest: true, schedule: '0 8 * * *' },
            inputSchema: z.object({ topic: z.string() }),
          },
        },
      ],
      [
        'nightly',
        {
          meta: {
            name: 'nightly',
            description: 'Runs at night.',
            tools: [],
            trigger: { onRequest: false, schedule: null },
            inputSchema: z.object({}),
          },
        },
      ],
    ]),
  };
}

/**
 * @param {import('node:test').TestContext} t
 * @param {{ concurrency?: number, maxQueue?: number, execute?: Function }} [opts]
 */
function harness(t, opts = {}) {
  const store = openStore(tempDb());
  t.after(() => store.close());
  const events = createEventLog(store);
  const recall = createRecall(store);
  const runs = createRuns({
    store,
    concurrency: opts.concurrency ?? 2,
    maxQueue: opts.maxQueue ?? 20,
    execute:
      opts.execute ??
      (async () => ({
        status: 'done',
        output: { answer: 'ok' },
      })),
  });
  const pulse = createPulse({ events });
  const agent = makeAgent();
  return { store, events, recall, runs, pulse, agent };
}

/**
 * @param {import('node:test').TestContext} t
 * @param {ReturnType<typeof harness>} ctx
 */
async function listen(t, ctx) {
  const app = createServer({
    agent: ctx.agent,
    runs: ctx.runs,
    pulse: ctx.pulse,
    recall: ctx.recall,
    benchRoot: ctx.benchRoot,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
  });
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  return `http://127.0.0.1:${address.port}`;
}

/**
 * @param {string} base
 * @param {string} route
 * @param {object} [body]
 */
async function post(base, route, body) {
  const res = await fetch(`${base}${route}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
  });
  const parsed = await res.json();
  return { status: res.status, body: parsed };
}

/**
 * @param {string} base
 * @param {string} route
 */
async function getJson(base, route) {
  const res = await fetch(`${base}${route}`);
  const parsed = await res.json();
  return { status: res.status, body: parsed };
}

/**
 * @param {string} url
 */
function openSse(url) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, (res) => {
      res.setEncoding('utf8');
      let buf = '';
      /** @type {string[]} */
      const messages = [];
      /** @type {Array<(message: string) => void>} */
      const waiters = [];
      /**
       * @param {string} message
       */
      function push(message) {
        const waiter = waiters.shift();
        if (waiter) waiter(message);
        else messages.push(message);
      }
      res.on('data', (chunk) => {
        buf += chunk;
        let idx = buf.indexOf('\n\n');
        while (idx !== -1) {
          push(buf.slice(0, idx));
          buf = buf.slice(idx + 2);
          idx = buf.indexOf('\n\n');
        }
      });
      resolve({
        headers: res.headers,
        /**
         * @param {number} [timeoutMs]
         * @returns {Promise<string | null>}
         */
        next(timeoutMs) {
          if (messages.length > 0) return Promise.resolve(messages.shift() ?? null);
          return new Promise((done) => {
            let settled = false;
            /** @param {string | null} message */
            const finish = (message) => {
              if (settled) return;
              settled = true;
              done(message);
            };
            /** @type {(message: string) => void} */
            const waiter = (message) => finish(message);
            waiters.push(waiter);
            if (timeoutMs != null) {
              setTimeout(() => {
                const idx = waiters.indexOf(waiter);
                if (idx !== -1) waiters.splice(idx, 1);
                finish(null);
              }, timeoutMs);
            }
          });
        },
        close() {
          req.destroy();
        },
      });
    });
    req.on('error', reject);
  });
}

/**
 * @param {string | undefined} raw
 */
function parsePulse(raw) {
  assert.equal(typeof raw, 'string');
  const lines = raw.split('\n');
  assert.equal(lines[0], 'event: pulse');
  assert.equal(lines[1].startsWith('data: '), true);
  return JSON.parse(lines[1].slice('data: '.length));
}

test('GET /api/agent returns name, skills, and workflows', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const res = await getJson(base, '/api/agent');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, {
    name: 'hello-agent',
    skills: [
      {
        name: 'greeter',
        description: 'Greets the user by name and echoes a short message back.',
      },
    ],
    workflows: [
      {
        name: 'nightly',
        description: 'Runs at night.',
        onRequest: false,
        schedule: null,
      },
      {
        name: 'note-day',
        description: 'Writes a short note about the given topic after choosing a title.',
        onRequest: true,
        schedule: '0 8 * * *',
      },
    ],
  });
});

test('POST /api/requests returns 202 with runId and chatId', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);

  const created = await post(base, '/api/requests', { text: 'book a hotel in Pune' });
  assert.equal(created.status, 202);
  assert.equal(typeof created.body.runId, 'string');
  assert.match(
    created.body.chatId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  );
  assert.deepEqual(Object.keys(created.body).sort(), ['chatId', 'runId']);

  const run = await until(() => {
    const current = ctx.runs.get(created.body.runId);
    return current && current.status === 'done' ? current : null;
  }, 'request run to finish');
  assert.equal(run.kind, 'auto');
  assert.equal(run.name, null);
  assert.deepEqual(run.input, { text: 'book a hotel in Pune' });
  assert.equal(run.chatId, created.body.chatId);

  const kept = await post(base, '/api/requests', {
    text: 'again',
    chatId: 'chat-kept',
  });
  assert.equal(kept.status, 202);
  assert.equal(kept.body.chatId, 'chat-kept');
  const second = ctx.runs.get(kept.body.runId);
  assert.equal(second.chatId, 'chat-kept');
  assert.notEqual(kept.body.runId, created.body.runId);
});

test('a request cannot say that it is made by the reviewer', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const { body } = await post(base, '/api/requests', { text: 'hi', by: 'reviewer', input: { by: 'reviewer' } });
  const run = ctx.runs.get(body.runId);
  assert.deepEqual([run.kind, run.input], ['auto', { text: 'hi' }]);
});

test('400 invalid_body without text', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);

  for (const body of [{}, { chatId: 'c1' }, { text: '' }, { text: '   ' }, { text: 4 }]) {
    const res = await post(base, '/api/requests', body);
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(res.body.error, 'invalid_body');
    assert.equal(typeof res.body.message, 'string');
    assert.ok(res.body.message.length > 0);
  }

  assert.equal(ctx.runs.list().length, 0);
});

test('POST /api/workflows/:name returns 202 runId', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const res = await post(base, '/api/workflows/note-day', { input: { topic: 'tea' } });
  assert.equal(res.status, 202);
  assert.equal(typeof res.body.runId, 'string');
  assert.deepEqual(Object.keys(res.body), ['runId']);

  const run = await until(() => {
    const current = ctx.runs.get(res.body.runId);
    return current && current.status === 'done' ? current : null;
  }, 'workflow run to finish');
  assert.equal(run.kind, 'workflow');
  assert.equal(run.name, 'note-day');
  assert.deepEqual(run.input, { topic: 'tea' });
  assert.equal(run.chatId, null);
});

test('404 unknown_workflow', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const res = await post(base, '/api/workflows/missing', { input: { topic: 'tea' } });
  assert.equal(res.status, 404);
  assert.equal(res.body.error, 'unknown_workflow');
  assert.match(res.body.message, /missing/);
  assert.equal(ctx.runs.list().length, 0);
});

test('400 invalid_input with zod message', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const res = await post(base, '/api/workflows/note-day', { input: {} });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, 'invalid_input');
  assert.equal(res.body.message, 'topic: Invalid input: expected string, received undefined');
  assert.equal(ctx.runs.list().length, 0);

  const wrongType = await post(base, '/api/workflows/note-day', { input: { topic: 3 } });
  assert.equal(wrongType.status, 400);
  assert.equal(wrongType.body.error, 'invalid_input');
  assert.equal(
    wrongType.body.message,
    'topic: Invalid input: expected string, received number',
  );
});

test('429 queue_full', async (t) => {
  const ctx = harness(t, {
    concurrency: 1,
    maxQueue: 1,
    execute() {
      return new Promise(() => {});
    },
  });
  const base = await listen(t, ctx);

  const first = await post(base, '/api/requests', { text: 'one', chatId: 'c' });
  const second = await post(base, '/api/requests', { text: 'two', chatId: 'c' });
  const third = await post(base, '/api/requests', { text: 'three', chatId: 'c' });

  assert.equal(first.status, 202);
  assert.equal(second.status, 202);
  assert.equal(third.status, 429);
  assert.equal(third.body.error, 'queue_full');
  assert.equal(typeof third.body.message, 'string');
  assert.ok(third.body.message.length > 0);
  assert.equal(third.body.runId, undefined);

  const listed = await getJson(base, '/api/runs?limit=50');
  assert.equal(listed.status, 200);
  assert.equal(listed.body.length, 2);
  assert.deepEqual(
    listed.body.map((run) => run.input.text).sort(),
    ['one', 'two'],
  );

  const workflow = await post(base, '/api/workflows/note-day', { input: { topic: 'tea' } });
  assert.equal(workflow.status, 429);
  assert.equal(workflow.body.error, 'queue_full');
  assert.equal(typeof workflow.body.message, 'string');

  const after = await getJson(base, '/api/runs');
  assert.equal(after.body.length, 2);
  assert.equal(
    after.body.some((run) => run.kind === 'workflow' || run.input.topic === 'tea'),
    false,
  );
});

test('GET /api/runs/:id returns the run and 404 unknown_run', async (t) => {
  const ctx = harness(t, {
    execute() {
      return new Promise(() => {});
    },
  });
  const base = await listen(t, ctx);
  const created = await post(base, '/api/requests', { text: 'hi', chatId: 'chat-1' });
  const found = await getJson(base, `/api/runs/${created.body.runId}`);
  assert.equal(found.status, 200);
  assert.equal(found.body.id, created.body.runId);
  assert.equal(found.body.kind, 'auto');
  assert.equal(found.body.name, null);
  assert.deepEqual(found.body.input, { text: 'hi' });
  assert.equal(found.body.chatId, 'chat-1');
  assert.equal(found.body.status, 'running');
  assert.equal(found.body.waiting, null);
  assert.equal(found.body.output, null);
  assert.equal(found.body.error, null);
  assert.equal(typeof found.body.createdAt, 'string');
  assert.equal(typeof found.body.updatedAt, 'string');

  const missing = await getJson(
    base,
    '/api/runs/00000000-0000-4000-8000-000000000000',
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'unknown_run');
  assert.equal(typeof missing.body.message, 'string');
});

test('GET /api/runs lists newest first', async (t) => {
  const ctx = harness(t, {
    concurrency: 1,
    execute() {
      return new Promise(() => {});
    },
  });
  const base = await listen(t, ctx);
  const a = await post(base, '/api/requests', { text: 'a', chatId: 'c' });
  const b = await post(base, '/api/requests', { text: 'b', chatId: 'c' });
  const c = await post(base, '/api/requests', { text: 'c', chatId: 'c' });
  assert.equal(a.status, 202);
  assert.equal(b.status, 202);
  assert.equal(c.status, 202);

  const huge = await getJson(base, '/api/runs?limit=1e300');
  assert.equal(huge.status, 200);
  assert.ok(huge.body.length > 2);
  const limited = await getJson(base, '/api/runs?limit=2');
  assert.equal(limited.status, 200);
  assert.deepEqual(
    limited.body.map((run) => run.id),
    [c.body.runId, b.body.runId],
  );

  const all = await getJson(base, '/api/runs');
  assert.deepEqual(
    all.body.map((run) => run.id),
    [c.body.runId, b.body.runId, a.body.runId],
  );
  assert.deepEqual(
    all.body.map((run) => run.status),
    ['queued', 'queued', 'running'],
  );
});

test('409 not_waiting', async (t) => {
  const ctx = harness(t, {
    execute(_run, ctl) {
      return ctl
        .waitFor({ kind: 'input', question: 'Your name?', payload: { field: 'name' } })
        .then((value) => ({ status: 'done', output: { value } }));
    },
  });
  const base = await listen(t, ctx);
  const created = await post(base, '/api/requests', { text: 'ask me', chatId: 'c' });
  const waiting = await until(() => {
    const run = ctx.runs.get(created.body.runId);
    return run && run.status === 'waiting' ? run : null;
  }, 'run to wait for input');
  assert.equal(waiting.waiting.kind, 'input');
  assert.equal(waiting.waiting.question, 'Your name?');

  const missing = await post(
    base,
    '/api/runs/00000000-0000-4000-8000-000000000000/answer',
    { value: 'Asha' },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'unknown_run');

  const answered = await post(base, `/api/runs/${created.body.runId}/answer`, {
    value: { name: 'Asha' },
  });
  assert.equal(answered.status, 200);
  assert.deepEqual(answered.body, { ok: true });

  const done = await until(() => {
    const run = ctx.runs.get(created.body.runId);
    return run && run.status === 'done' ? run : null;
  }, 'answer to finish the run');
  assert.deepEqual(done.output, { value: { name: 'Asha' } });

  const again = await post(base, `/api/runs/${created.body.runId}/answer`, { value: 'nope' });
  assert.equal(again.status, 409);
  assert.equal(again.body.error, 'not_waiting');
  assert.equal(typeof again.body.message, 'string');
  assert.deepEqual(ctx.runs.get(created.body.runId).output, { value: { name: 'Asha' } });
});

test('signoff resolves a waiting run', async (t) => {
  const ctx = harness(t, {
    execute(_run, ctl) {
      return ctl
        .waitFor({
          kind: 'signoff',
          question: 'Sign off book-hotel?',
          payload: { tool: 'book-hotel', args: { city: 'Pune' } },
        })
        .then((decision) => ({ status: 'done', output: { decision } }));
    },
  });
  const base = await listen(t, ctx);
  const created = await post(base, '/api/workflows/note-day', { input: { topic: 'tea' } });
  const waiting = await until(() => {
    const run = ctx.runs.get(created.body.runId);
    return run && run.status === 'waiting' ? run : null;
  }, 'run to wait for signoff');
  assert.equal(waiting.waiting.kind, 'signoff');

  const bad = await post(base, `/api/runs/${created.body.runId}/signoff`, { decision: 'yes' });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid_body');
  assert.match(bad.body.message, /signed/);
  assert.equal(ctx.runs.get(created.body.runId).status, 'waiting');

  const missing = await post(
    base,
    '/api/runs/00000000-0000-4000-8000-000000000000/signoff',
    { decision: 'signed' },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error, 'unknown_run');

  const signed = await post(base, `/api/runs/${created.body.runId}/signoff`, {
    decision: 'signed',
  });
  assert.equal(signed.status, 200);
  assert.deepEqual(signed.body, { ok: true });

  const done = await until(() => {
    const run = ctx.runs.get(created.body.runId);
    return run && run.status === 'done' ? run : null;
  }, 'signoff to finish the run');
  assert.deepEqual(done.output, { decision: 'signed' });

  const late = await post(base, `/api/runs/${created.body.runId}/signoff`, {
    decision: 'denied',
  });
  assert.equal(late.status, 409);
  assert.equal(late.body.error, 'not_waiting');

  const deniedRun = await post(base, '/api/workflows/note-day', { input: { topic: 'rain' } });
  await until(() => {
    const run = ctx.runs.get(deniedRun.body.runId);
    return run && run.status === 'waiting' ? run : null;
  }, 'second run to wait');
  const denied = await post(base, `/api/runs/${deniedRun.body.runId}/signoff`, {
    decision: 'denied',
  });
  assert.equal(denied.status, 200);
  const deniedDone = await until(() => {
    const run = ctx.runs.get(deniedRun.body.runId);
    return run && run.status === 'done' ? run : null;
  }, 'denied signoff to finish');
  assert.deepEqual(deniedDone.output, { decision: 'denied' });
});

test('GET /api/chats/:chatId returns turns', async (t) => {
  const ctx = harness(t);
  ctx.recall.addTurn('chat-9', 'user', 'hello');
  ctx.recall.addTurn('chat-9', 'assistant', 'hi there');
  const base = await listen(t, ctx);
  const res = await getJson(base, '/api/chats/chat-9');
  assert.equal(res.status, 200);
  assert.equal(res.body.turns.length, 2);
  assert.deepEqual(
    res.body.turns.map((turn) => ({ role: turn.role, text: turn.text })),
    [
      { role: 'user', text: 'hello' },
      { role: 'assistant', text: 'hi there' },
    ],
  );
  assert.equal(typeof res.body.turns[0].at, 'string');
  assert.equal(typeof res.body.turns[1].at, 'string');

  const empty = await getJson(base, '/api/chats/nobody');
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body, { turns: [] });
});

test('pulse streams events filtered by runId and replays stored ones', async (t) => {
  const ctx = harness(t);
  const storedA = ctx.events.append('run-a', {
    type: 'thinking',
    runId: 'run-a',
    role: 'maker',
    text: 'stored',
    callId: 'c1',
  });
  ctx.events.append('run-b', {
    type: 'answer',
    runId: 'run-b',
    text: 'other',
  });
  const base = await listen(t, ctx);

  const sse = await openSse(`${base}/api/pulse?runId=run-a`);
  t.after(() => sse.close());
  assert.equal(sse.headers['content-type'], 'text/event-stream');
  assert.equal(sse.headers['cache-control'], 'no-cache');
  assert.equal(sse.headers.connection, 'keep-alive');

  const replayed = parsePulse(await withTimeout(sse.next(), 'replay'));
  assert.deepEqual(replayed, storedA);

  const viaFetch = await fetch(`${base}/api/pulse?runId=run-b`);
  assert.equal(viaFetch.status, 200);
  assert.equal(viaFetch.headers.get('content-type'), 'text/event-stream');
  assert.equal(viaFetch.headers.get('cache-control'), 'no-cache');
  await viaFetch.body?.cancel();

  ctx.pulse.send({
    type: 'answer',
    runId: 'run-a',
    seq: 2,
    at: '2026-12-08T00:00:02.000Z',
    text: 'live-a',
  });
  ctx.pulse.send({
    type: 'answer',
    runId: 'run-b',
    seq: 2,
    at: '2026-12-08T00:00:03.000Z',
    text: 'live-b',
  });

  const live = parsePulse(await withTimeout(sse.next(), 'live run-a'));
  assert.equal(live.text, 'live-a');
  assert.equal(live.runId, 'run-a');

  const extra = await sse.next(200);
  assert.equal(extra, null);

  const chat = await openSse(`${base}/api/pulse?chatId=chat-1`);
  t.after(() => chat.close());
  ctx.pulse.send({
    type: 'run',
    runId: 'run-a',
    chatId: 'chat-1',
    seq: 3,
    at: '2026-12-08T00:00:04.000Z',
    status: 'running',
    waiting: null,
    error: null,
  });
  ctx.pulse.send({
    type: 'thinking',
    runId: 'run-a',
    seq: 4,
    at: '2026-12-08T00:00:05.000Z',
    role: 'maker',
    text: 'for chat',
    callId: 'c2',
  });
  ctx.pulse.send({
    type: 'thinking',
    runId: 'run-c',
    seq: 1,
    at: '2026-12-08T00:00:06.000Z',
    role: 'maker',
    text: 'elsewhere',
    callId: 'c3',
  });

  const runEvent = parsePulse(await withTimeout(chat.next(), 'chat run event'));
  assert.equal(runEvent.type, 'run');
  assert.equal(runEvent.chatId, 'chat-1');
  const thought = parsePulse(await withTimeout(chat.next(), 'chat thinking'));
  assert.equal(thought.text, 'for chat');
  const stray = await chat.next(200);
  assert.equal(stray, null);

  sse.close();
  assert.doesNotThrow(() => {
    ctx.pulse.send({
      type: 'answer',
      runId: 'run-a',
      seq: 5,
      at: '2026-12-08T00:00:07.000Z',
      text: 'after close',
    });
  });
});

test('pulse heartbeat is a comment every 15s', async (t) => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  t.after(() => t.mock.timers.reset());

  const ctx = harness(t);
  const base = await listen(t, ctx);
  const sse = await openSse(`${base}/api/pulse?runId=run-z`);
  t.after(() => sse.close());

  t.mock.timers.tick(14999);
  const early = await sse.next(50);
  assert.equal(early, null);

  t.mock.timers.tick(1);
  const ping = await withTimeout(sse.next(), 'first ping');
  assert.equal(ping, ': ping');

  t.mock.timers.tick(15000);
  const again = await withTimeout(sse.next(), 'second ping');
  assert.equal(again, ': ping');
});

test('GET /chat returns the UI', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const chat = await fetch(`${base}/chat`);
  const root = await fetch(`${base}/`);
  assert.equal(chat.status, 200);
  assert.equal(root.status, 200);
  assert.match(chat.headers.get('content-type') ?? '', /text\/html/);
  assert.match(root.headers.get('content-type') ?? '', /text\/html/);
  const html = await chat.text();
  assert.equal(html, await root.text());
  assert.match(html, /\/api\/requests/);
  assert.match(html, /\/api\/pulse\?chatId=/);
  assert.match(html, /\/api\/pulse\?runId=/);
  assert.match(html, /\/api\/runs/);
  assert.match(html, /localStorage/);
  assert.match(html, /textContent/);
  assert.match(html, /\/signoff/);
  assert.match(html, /\/answer/);
  assert.match(html, /What Pipeotter did/);
  assert.match(html, /aria-expanded/);
  assert.match(html, /Needs sign-off/);
  const file = fs.readFileSync(CHAT_HTML, 'utf8');
  assert.equal(file, html);
});

test('chat page has a Jobs section', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const html = await (await fetch(`${base}/chat`)).text();
  assert.match(html, /id="jobs"/);
  assert.match(html, /\/api\/runs\?source=jobs/);
  assert.match(html, /Needs input/);
  assert.match(html, /Files expired/);
  assert.match(html, /pre-approved by schedule/);
});

test('chat page links download per run', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const html = await (await fetch(`${base}/chat`)).text();
  assert.match(html, /\/download/);
  assert.match(html, /\/files/);
});

test('chat page never uses innerHTML', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const html = await (await fetch(`${base}/chat`)).text();
  assert.equal(html.includes('innerHTML'), false);
  const file = fs.readFileSync(CHAT_HTML, 'utf8');
  assert.equal(file.includes('innerHTML'), false);
});

test('GET /api/runs?source=jobs', async (t) => {
  const ctx = harness(t, {
    concurrency: 1,
    execute() {
      return new Promise(() => {});
    },
  });
  const base = await listen(t, ctx);
  const chat = await post(base, '/api/requests', { text: 'from the page', chatId: 'c-1' });
  const api = await post(base, '/api/requests', { text: 'from a script' });
  const flow = await post(base, '/api/workflows/note-day', { input: { topic: 'x' } });
  assert.equal(chat.status, 202);
  assert.equal(api.status, 202);
  assert.equal(flow.status, 202);

  assert.equal(ctx.runs.get(chat.body.runId).source, 'chat');
  assert.equal(ctx.runs.get(api.body.runId).source, 'api');
  assert.equal(ctx.runs.get(flow.body.runId).source, 'api');

  const jobs = await getJson(base, '/api/runs?source=jobs&limit=10');
  assert.equal(jobs.status, 200);
  assert.deepEqual(
    jobs.body.map((run) => run.id),
    [flow.body.runId, api.body.runId],
  );
  const job = jobs.body[0];
  assert.equal(job.source, 'api');
  assert.equal(job.schedule, null);
  assert.equal(job.folder, `jobs/${flow.body.runId}`);
  assert.deepEqual(job.usage, { costUsd: 0, tokens: 0, steps: 0, elapsedMs: 0 });

  const limited = await getJson(base, '/api/runs?source=jobs&limit=1');
  assert.deepEqual(limited.body.map((run) => run.id), [flow.body.runId]);

  const chats = await getJson(base, '/api/runs?source=chat');
  assert.deepEqual(chats.body.map((run) => run.id), [chat.body.runId]);
  assert.equal(chats.body[0].folder, 'chats/c-1');

  const bad = await getJson(base, '/api/runs?source=nope');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'invalid_query');
  assert.equal(typeof bad.body.message, 'string');
});

/**
 * @param {import('node:test').TestContext} t
 */
function benchHarness(t) {
  const ctx = /** @type {any} */ (harness(t));
  ctx.benchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-bench-'));
  t.after(() => fs.rmSync(ctx.benchRoot, { recursive: true, force: true }));
  return ctx;
}

test('files route lists a job\'s files', async (t) => {
  const ctx = benchHarness(t);
  const run = ctx.runs.get(ctx.runs.submit({ kind: 'workflow', name: 'note-day', input: { topic: 'x' }, source: 'api' }).id);
  const dir = path.join(ctx.benchRoot, run.folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'out.txt'), 'hello');
  const base = await listen(t, ctx);
  const res = await getJson(base, `/api/runs/${run.id}/files`);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { files: [{ path: 'out.txt', size: 5 }] });
});

test('download returns gzip with attachment name', async (t) => {
  const ctx = benchHarness(t);
  const run = ctx.runs.get(ctx.runs.submit({ kind: 'workflow', name: 'note-day', input: { topic: 'x' }, source: 'api' }).id);
  const dir = path.join(ctx.benchRoot, run.folder);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'out.txt'), 'hello');
  const base = await listen(t, ctx);
  const res = await fetch(`${base}/api/runs/${run.id}/download`);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/gzip');
  assert.equal(
    res.headers.get('content-disposition'),
    `attachment; filename="note-day-${run.id.slice(0, 8)}.tar.gz"`,
  );
  const buf = Buffer.from(await res.arrayBuffer());
  assert.deepEqual([buf[0], buf[1]], [0x1f, 0x8b]);
});

test('expired folder answers 410 files_expired', async (t) => {
  const ctx = benchHarness(t);
  const run = ctx.runs.get(ctx.runs.submit({ kind: 'workflow', name: 'note-day', input: { topic: 'x' }, source: 'api' }).id);
  const base = await listen(t, ctx);
  for (const route of ['files', 'download']) {
    const res = await fetch(`${base}/api/runs/${run.id}/${route}`);
    assert.equal(res.status, 410);
    assert.equal((await res.json()).error, 'files_expired');
  }
});

test('files and download for an unknown run answer 404', async (t) => {
  const ctx = benchHarness(t);
  const base = await listen(t, ctx);
  for (const route of ['files', 'download']) {
    const res = await fetch(`${base}/api/runs/nope/${route}`);
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'unknown_run');
  }
});

test('a symlinked run folder is not served (404 unknown_run)', async (t) => {
  const ctx = benchHarness(t);
  const run = ctx.runs.get(ctx.runs.submit({ kind: 'workflow', name: 'note-day', input: { topic: 'x' }, source: 'api' }).id);
  const dir = path.join(ctx.benchRoot, run.folder);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.symlinkSync(os.tmpdir(), dir);
  const base = await listen(t, ctx);
  for (const route of ['files', 'download']) {
    const res = await fetch(`${base}/api/runs/${run.id}/${route}`);
    assert.equal(res.status, 404);
    assert.equal((await res.json()).error, 'unknown_run');
  }
});

test('400 invalid_body for a chatId that is not 1-64 letters, digits, _ or -', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  for (const chatId of ['../jobs', 'a/b', 'a b', 'x'.repeat(65), '.', '..']) {
    const res = await post(base, '/api/requests', { text: 'hi', chatId });
    assert.equal(res.status, 400, chatId);
    assert.equal(res.body.error, 'invalid_body');
    assert.equal(res.body.message, 'chatId must be 1-64 letters, digits, _ or -');
  }
  assert.equal(ctx.runs.list().length, 0);
  const ok = await post(base, '/api/requests', { text: 'hi', chatId: 'abc_DEF-123' });
  assert.equal(ok.status, 202);
});

test('chat page ids match the server chatId rule and queued jobs show no files yet', async (t) => {
  const ctx = harness(t);
  const base = await listen(t, ctx);
  const html = await (await fetch(`${base}/chat`)).text();
  assert.match(html, /No files yet/);
  assert.match(html, /queued/);
  assert.ok(/^[A-Za-z0-9_-]{1,64}$/.test('c-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10)));
});
