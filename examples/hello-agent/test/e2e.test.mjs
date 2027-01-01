import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { start } from '@pipeotter/runtime';

const exampleDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repoRoot = path.resolve(exampleDir, '../..');
const scriptPath = path.join(exampleDir, 'test', 'mock-script.json');

/**
 * @param {import('node:test').TestContext} t
 */
async function withAgent(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-hello-'));
  await fs.cp(exampleDir, dir, {
    recursive: true,
    filter: (src) => path.basename(src) !== 'node_modules',
  });
  await fs.symlink(
    path.join(repoRoot, 'node_modules'),
    path.join(dir, 'node_modules'),
    'dir',
  );
  /** @type {Array<{ stop: () => Promise<void> }>} */
  const running = [];
  t.after(async () => {
    for (const started of running.reverse()) {
      await started.stop();
    }
    await fs.rm(dir, { recursive: true, force: true });
  });

  return {
    dir,
    /**
     * @param {{ config?: Record<string, unknown>, Cron?: unknown }} [opts]
     */
    async start(opts = {}) {
      const started = await start({
        dir,
        config: { port: 0, ...opts.config },
        env: { PIPEOTTER_MOCK_BRAIN: scriptPath },
        ...(opts.Cron ? { Cron: opts.Cron } : {}),
      });
      running.push(started);
      return started;
    },
  };
}

/**
 * @param {string} url
 * @param {string} pathname
 * @param {object} body
 */
async function post(url, pathname, body) {
  const res = await fetch(url + pathname, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  /** @type {any} */
  let parsed = text;
  try {
    parsed = JSON.parse(text);
  } catch {
    // keep the raw body for the assertion
  }
  return { status: res.status, body: parsed };
}

/**
 * @param {string} url
 * @param {string} id
 * @param {(run: any) => boolean} ready
 * @param {string} label
 */
async function waitRun(url, id, ready, label) {
  const started = Date.now();
  /** @type {any} */
  let last;
  while (Date.now() - started < 8000) {
    const res = await fetch(`${url}/api/runs/${id}`);
    last = await res.json();
    if (ready(last)) return last;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error(`timed out waiting for ${label}: ${JSON.stringify(last)}`);
}

/**
 * @param {string} url
 * @param {string} runId
 */
async function pulseEvents(url, runId) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 3000);
  /** @type {Array<Record<string, unknown>>} */
  const events = [];
  try {
    const res = await fetch(`${url}/api/pulse?runId=${encodeURIComponent(runId)}`, {
      signal: ac.signal,
      headers: { accept: 'text/event-stream' },
    });
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    while (!events.some((event) => event.type === 'answer' || event.type === 'error')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      const chunks = buf.split('\n\n');
      buf = chunks.pop() ?? '';
      for (const chunk of chunks) {
        const line = chunk.split('\n').find((item) => item.startsWith('data: '));
        if (!line) continue;
        events.push(JSON.parse(line.slice(6)));
      }
    }
    await reader.cancel().catch(() => {});
  } catch (err) {
    if (err instanceof Error && err.name !== 'AbortError') throw err;
  } finally {
    clearTimeout(timer);
    ac.abort();
  }
  return events;
}

/**
 * @param {string} dir
 */
async function noteFiles(dir) {
  const jobs = path.join(dir, 'bench', 'jobs');
  /** @type {Array<{ file: string, text: string }>} */
  const notes = [];
  let entries;
  try {
    entries = await fs.readdir(jobs, { withFileTypes: true });
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return notes;
    throw err;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const file = path.join(jobs, entry.name, 'note.txt');
    try {
      notes.push({ file, text: await fs.readFile(file, 'utf8') });
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') throw err;
    }
  }
  return notes;
}

test('chat question answered via POST /api/requests', async (t) => {
  const agent = await withAgent(t);
  const started = await agent.start();
  const created = await post(started.url, '/api/requests', { text: 'How are you?' });
  assert.equal(created.status, 202);
  assert.equal(typeof created.body.runId, 'string');
  assert.equal(typeof created.body.chatId, 'string');

  const run = await waitRun(
    started.url,
    created.body.runId,
    (item) => item.status === 'done' || item.status === 'failed',
    'chat answer',
  );
  assert.equal(run.status, 'done', JSON.stringify(run.error ?? run));
  assert.equal(typeof run.output?.answer, 'string');
  assert.ok(run.output.answer.length > 0);
});

test('"Please greet Asha" → greeter skill → answer mentions Asha', async (t) => {
  const agent = await withAgent(t);
  const started = await agent.start();
  const created = await post(started.url, '/api/requests', { text: 'Please greet Asha' });
  assert.equal(created.status, 202);

  const run = await waitRun(
    started.url,
    created.body.runId,
    (item) => item.status === 'done' || item.status === 'failed',
    'greeter answer',
  );
  assert.equal(run.status, 'done', JSON.stringify(run.error ?? run));
  assert.match(run.output.answer, /asha/i);

  const events = await pulseEvents(started.url, created.body.runId);
  assert.ok(
    events.some((event) => event.type === 'tool_call' && event.tool === 'echo'),
    'greeter skill calls echo',
  );
});

test('POST /api/workflows/note-day waits for signoff; POST signoff signed → done and note.txt written in the job bench', async (t) => {
  const agent = await withAgent(t);
  const started = await agent.start();
  const created = await post(started.url, '/api/workflows/note-day', {
    input: { topic: 'tea' },
  });
  assert.equal(created.status, 202);

  const waiting = await waitRun(
    started.url,
    created.body.runId,
    (item) => item.status === 'waiting' || item.status === 'failed' || item.status === 'done',
    'signoff wait',
  );
  assert.equal(waiting.status, 'waiting', JSON.stringify(waiting.error ?? waiting));
  assert.equal(waiting.waiting.kind, 'signoff');
  assert.match(waiting.waiting.question, /write-note/);
  assert.equal((await noteFiles(agent.dir)).length, 0);

  const signed = await post(started.url, `/api/runs/${created.body.runId}/signoff`, {
    decision: 'signed',
  });
  assert.equal(signed.status, 200);
  assert.deepEqual(signed.body, { ok: true });

  const run = await waitRun(
    started.url,
    created.body.runId,
    (item) => item.status === 'done' || item.status === 'failed',
    'note-day done',
  );
  assert.equal(run.status, 'done', JSON.stringify(run.error ?? run));
  assert.deepEqual(run.output, { title: 'Tea' });

  const notes = await noteFiles(agent.dir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].text, 'Tea\n\ntea');
  assert.equal(path.basename(path.dirname(notes[0].file)), created.body.runId);
});

test('scheduled note-day with preapprove writes note.txt unattended', async (t) => {
  const agent = await withAgent(t);
  /** @type {Array<{ pattern: string, fn: () => void }>} */
  const ticks = [];
  class FakeCron {
    /**
     * @param {string} pattern
     * @param {() => void} fn
     */
    constructor(pattern, fn) {
      ticks.push({ pattern, fn });
    }

    stop() {}
  }
  const started = await agent.start({
    Cron: FakeCron,
    config: {
      schedules: [
        {
          name: 'daily-tea',
          workflow: 'note-day',
          cron: '0 9 * * *',
          input: { topic: 'tea' },
          preapprove: ['write-note'],
        },
      ],
    },
  });
  assert.deepEqual(ticks.map((tick) => tick.pattern), ['0 9 * * *']);

  ticks[0].fn();
  const [queued] = started.runs.list({ source: 'schedule' });
  assert.ok(queued, 'the clock tick queued a run');
  assert.equal(queued.schedule, 'daily-tea');

  const run = await waitRun(
    started.url,
    queued.id,
    (item) => item.status === 'done' || item.status === 'failed' || item.status === 'waiting',
    'scheduled note-day',
  );
  assert.equal(run.status, 'done', JSON.stringify(run.waiting ?? run.error ?? run));
  assert.deepEqual(run.output, { title: 'Tea' });

  const notes = await noteFiles(agent.dir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].text, 'Tea\n\ntea');
  assert.equal(path.basename(path.dirname(notes[0].file)), queued.id);
});

test('invalid agent refuses to start listing the problem', async (t) => {
  const agent = await withAgent(t);
  await fs.writeFile(
    path.join(agent.dir, 'AGENT.md'),
    `---
format: 2
name: hello-agent
brains:
  maker: claude-code/sonnet
  checker: claude-code/opus
  fast: claude-code/haiku
---
# Who you are
Broken format.
`,
  );

  await assert.rejects(
    () => agent.start(),
    (err) => {
      assert.equal(err.name, 'AgentInvalid');
      assert.equal(err.code, 'agent_invalid');
      assert.equal(err.message, 'AGENT.md format 2 not supported (expected 1)');
      assert.deepEqual(err.problems, ['AGENT.md format 2 not supported (expected 1)']);
      return true;
    },
  );
});

test('restart resumes a waiting run', async (t) => {
  const agent = await withAgent(t);
  const first = await agent.start();
  const created = await post(first.url, '/api/workflows/note-day', {
    input: { topic: 'tea' },
  });
  assert.equal(created.status, 202);
  const runId = created.body.runId;

  const waiting = await waitRun(
    first.url,
    runId,
    (item) => item.status === 'waiting' || item.status === 'failed' || item.status === 'done',
    'signoff before restart',
  );
  assert.equal(waiting.status, 'waiting', JSON.stringify(waiting.error ?? waiting));
  assert.equal(waiting.waiting.kind, 'signoff');
  assert.equal((await noteFiles(agent.dir)).length, 0);

  await first.stop();

  const second = await agent.start();
  const again = await waitRun(
    second.url,
    runId,
    (item) => item.status === 'waiting' || item.status === 'failed' || item.status === 'done',
    'signoff after restart',
  );
  assert.equal(again.status, 'waiting', JSON.stringify(again.error ?? again));
  assert.equal(again.waiting.kind, 'signoff');
  assert.equal((await noteFiles(agent.dir)).length, 0);

  const signed = await post(second.url, `/api/runs/${runId}/signoff`, { decision: 'signed' });
  assert.equal(signed.status, 200);

  const run = await waitRun(
    second.url,
    runId,
    (item) => item.status === 'done' || item.status === 'failed',
    'done after restart signoff',
  );
  assert.equal(run.status, 'done', JSON.stringify(run.error ?? run));
  assert.deepEqual(run.output, { title: 'Tea' });

  const notes = await noteFiles(agent.dir);
  assert.equal(notes.length, 1);
  assert.equal(notes[0].text, 'Tea\n\ntea');
});
