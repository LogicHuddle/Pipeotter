import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { mockBrain } from '@pipeotter/testing';
import express from 'express';
import { z } from 'zod';
import { createBench } from '../src/bench/local.mjs';
import { createBrains } from '../src/brains/registry.mjs';
import { createExecutor } from '../src/core/execute.mjs';
import { createRecall } from '../src/core/recall.mjs';
import { defineWorkflow } from '../src/define.mjs';
import { mountMcp } from '../src/http/mcp.mjs';
import { loadAgent } from '../src/loader/index.mjs';
import { createEventLog } from '../src/store/events.mjs';
import { openStore } from '../src/store/db.mjs';
import { createRuns } from '../src/store/runs.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const agentDir = path.join(here, 'fixtures', 'agent-basic');

/**
 * @param {import('node:test').TestContext} t
 * @param {{ maker?: unknown[], checker?: unknown[], fast?: unknown[] }} script
 * @param {(agent: Awaited<ReturnType<typeof loadAgent>>) => void} [prepare]
 */
async function setup(t, script, prepare) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeotter-mcp-'));
  const store = openStore(path.join(root, 'pipeotter.db'));
  const agent = await loadAgent(agentDir);
  prepare?.(agent);
  const driver = mockBrain({
    maker: script.maker ?? [],
    checker: script.checker ?? [],
    fast: script.fast ?? [],
  });
  const brains = createBrains({ drivers: [driver], sleep: async () => {} });
  const bench = createBench({ root });
  const recall = createRecall(store);
  const events = createEventLog(store);
  const executor = createExecutor({
    agent,
    config: agent.config,
    brains,
    bench,
    store,
    recall,
    events,
  });
  const runs = createRuns({
    store,
    concurrency: 2,
    maxQueue: 20,
    execute: executor,
  });
  const app = express();
  app.use(express.json({ limit: '1mb' }));
  mountMcp(app, { agent, runs });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve, reject) => {
    server.once('listening', resolve);
    server.once('error', reject);
  });
  const address = /** @type {import('node:net').AddressInfo} */ (server.address());
  const client = new Client({ name: 'pipeotter-mcp-test', version: '0.1.0' });
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${address.port}/mcp`));
  await client.connect(transport);

  t.after(async () => {
    await client.close();
    server.closeAllConnections();
    await new Promise((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    store.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  return { agent, runs, client };
}

/**
 * @param {{ content?: Array<{ type?: string, text?: string }> }} result
 */
function textOf(result) {
  const block = result.content?.find((item) => item.type === 'text');
  assert.ok(block && typeof block.text === 'string', 'tool result has text');
  return block.text;
}

test('lists ask, run_status, answer and workflow tools', async (t) => {
  const { client } = await setup(t, {}, (agent) => {
    agent.workflows.set(
      'nightly',
      defineWorkflow({
        meta: {
          name: 'nightly',
          description: 'Runs at night.',
          tools: [],
          trigger: { onRequest: false, schedule: '0 0 * * *' },
          inputSchema: z.object({}),
        },
        async run() {
          return {};
        },
      }),
    );
  });

  const listed = await client.listTools();
  const names = listed.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['answer', 'ask', 'note-day', 'run_status']);
  const note = listed.tools.find((tool) => tool.name === 'note-day');
  assert.equal(
    note?.description,
    'Writes a short note about the given topic after choosing a title.',
  );
  assert.equal(note?.inputSchema?.properties?.topic?.type, 'string');
  assert.deepEqual(note?.inputSchema?.required, ['topic']);
});

test('ask returns answer', async (t) => {
  const { client } = await setup(t, {
    fast: [{
      needsAction: false,
      kind: 'none',
      name: null,
      input: null,
      reason: 'just chatting',
    }],
    maker: ['Doing well.'],
  });

  const result = await client.callTool({
    name: 'ask',
    arguments: { text: 'How are you?' },
  });
  assert.equal(textOf(result), 'Doing well.');
});

test('workflow waiting on signoff returns runId; answer "signed" completes', async (t) => {
  const { client } = await setup(t, {
    maker: [{ title: 'Rainy day' }],
    checker: [{ approved: true, feedback: 'title is fine' }],
  });

  const waiting = await client.callTool({
    name: 'note-day',
    arguments: { topic: 'rain' },
  });
  const waitingText = textOf(waiting);
  const prefix = 'Waiting (signoff): Sign off write-note? — call "answer" with runId ';
  assert.equal(waitingText.startsWith(prefix), true, waitingText);
  const runId = waitingText.slice(prefix.length);
  assert.match(runId, /^[0-9a-f-]{36}$/);

  const done = await client.callTool({
    name: 'answer',
    arguments: { runId, value: 'signed' },
  });
  assert.equal(textOf(done), JSON.stringify({ title: 'Rainy day' }));

  const status = await client.callTool({
    name: 'run_status',
    arguments: { runId },
  });
  const run = JSON.parse(textOf(status));
  assert.equal(run.status, 'done');
  assert.deepEqual(run.output, { title: 'Rainy day' });
});

test('ask rejects an invalid chatId without submitting a run', async (t) => {
  const { client, runs } = await setup(t, {});
  const result = await client.callTool({
    name: 'ask',
    arguments: { text: 'hi', chatId: '../jobs' },
  });
  assert.equal(textOf(result), 'chatId must be 1-64 letters, digits, _ or -');
  assert.equal(runs.list().length, 0);
});
