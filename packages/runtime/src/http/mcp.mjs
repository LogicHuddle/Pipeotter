import { randomUUID } from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

const POLL_MS = 500;
const WAIT_LIMIT_MS = 15 * 60 * 1000;
const SETTLED = new Set(['done', 'failed', 'paused', 'waiting']);

/**
 * @param {unknown} collection
 * @returns {unknown[]}
 */
function valuesOf(collection) {
  if (!collection) return [];
  if (typeof /** @type {{ values?: unknown }} */ (collection).values === 'function') {
    return [.../** @type {{ values: () => Iterable<unknown> }} */ (collection).values()];
  }
  if (Array.isArray(collection)) return collection;
  return [];
}

/**
 * @param {unknown} workflow
 * @returns {boolean}
 */
function onRequest(workflow) {
  const trigger = /** @type {{ meta?: { trigger?: { onRequest?: unknown } } }} */ (workflow).meta?.trigger;
  return trigger?.onRequest !== false;
}

/**
 * @param {{ content: Array<{ type: 'text', text: string }>, isError?: boolean }} result
 */
function textResult(text, isError = false) {
  return {
    content: [{ type: /** @type {'text'} */ ('text'), text }],
    ...(isError ? { isError: true } : {}),
  };
}

/**
 * @param {import('../store/runs.mjs').Run | null} run
 * @param {string} id
 */
function formatOutcome(run, id) {
  if (!run) return `Failed: unknown_run unknown run: ${id}`;
  if (run.status === 'done') {
    const output = run.output;
    if (output && typeof output === 'object' && typeof output.answer === 'string') {
      return output.answer;
    }
    return JSON.stringify(output ?? null);
  }
  if (run.status === 'waiting') {
    const kind = run.waiting?.kind ?? 'unknown';
    const question = run.waiting?.question ?? '';
    return `Waiting (${kind}): ${question} — call "answer" with runId ${run.id}`;
  }
  if (run.status === 'failed' || run.status === 'paused') {
    const code = run.error?.code ?? '';
    const message = run.error?.message ?? '';
    return `Failed: ${code} ${message}`;
  }
  return `Failed: timeout run still ${run.status}`;
}

/**
 * @param {import('../store/runs.mjs').Runs} runs
 * @param {string} id
 */
async function waitForSettle(runs, id) {
  const deadline = Date.now() + WAIT_LIMIT_MS;
  for (;;) {
    const run = runs.get(id);
    if (!run || SETTLED.has(run.status) || Date.now() >= deadline) return run;
    await new Promise((resolve) => setTimeout(resolve, POLL_MS));
  }
}

/**
 * @param {import('../store/runs.mjs').Runs} runs
 * @param {string} id
 */
async function outcome(runs, id) {
  const run = await waitForSettle(runs, id);
  return textResult(formatOutcome(run, id));
}

/**
 * @param {{ meta?: { name?: unknown }, workflows?: { values: () => Iterable<unknown> } }} agent
 * @param {import('../store/runs.mjs').Runs} runs
 */
function createMcpServer(agent, runs) {
  const name = typeof agent.meta?.name === 'string' && agent.meta.name ? agent.meta.name : 'pipeotter';
  const server = new McpServer({ name, version: '0.1.0' });

  server.registerTool(
    'ask',
    {
      description: 'Ask the agent. Waits until the run answers, fails, pauses, or needs input.',
      inputSchema: {
        text: z.string(),
        chatId: z.string().optional(),
      },
    },
    async ({ text, chatId }) => {
      if (chatId !== undefined && !/^[A-Za-z0-9_-]{1,64}$/.test(chatId)) {
        return { content: [{ type: 'text', text: 'chatId must be 1-64 letters, digits, _ or -' }] };
      }
      const id = runs.submit({
        kind: 'auto',
        input: { text },
        chatId: chatId ?? randomUUID(),
        source: 'mcp',
      }).id;
      return outcome(runs, id);
    },
  );

  const workflows = valuesOf(agent.workflows)
    .filter(onRequest)
    .sort((a, b) => {
      const left = /** @type {{ meta?: { name?: string } }} */ (a).meta?.name ?? '';
      const right = /** @type {{ meta?: { name?: string } }} */ (b).meta?.name ?? '';
      return left.localeCompare(right);
    });

  for (const workflow of workflows) {
    const meta = /** @type {{ meta?: { name?: string, description?: string, inputSchema?: import('zod').ZodType } }} */ (
      workflow
    ).meta;
    const toolName = meta?.name;
    if (!toolName || !meta?.inputSchema) continue;
    server.registerTool(
      toolName,
      {
        description: meta.description ?? toolName,
        inputSchema: meta.inputSchema,
      },
      async (args) => {
        const input = args && typeof args === 'object' ? /** @type {object} */ (args) : {};
        const id = runs.submit({
          kind: 'workflow',
          name: toolName,
          input,
          chatId: null,
          source: 'mcp',
        }).id;
        return outcome(runs, id);
      },
    );
  }

  server.registerTool(
    'run_status',
    {
      description: 'Return one run as JSON.',
      inputSchema: { runId: z.string() },
    },
    async ({ runId }) => {
      const run = runs.get(runId);
      if (!run) return textResult(`Failed: unknown_run unknown run: ${runId}`, true);
      return textResult(JSON.stringify(run));
    },
  );

  server.registerTool(
    'answer',
    {
      description: 'Answer a waiting run, then wait again. Sign-off values are "signed" or "denied".',
      inputSchema: { runId: z.string(), value: z.any() },
    },
    async ({ runId, value }) => {
      try {
        runs.answer(runId, value);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return textResult(`Failed: ${message} run is not waiting`, true);
      }
      return outcome(runs, runId);
    },
  );

  return server;
}

/**
 * Mount a stateless MCP Streamable HTTP endpoint at `/mcp`.
 * A new server and transport are created for every request.
 * @param {import('express').Express} app
 * @param {object} options
 * @param {{ meta?: { name?: unknown }, workflows?: { values: () => Iterable<unknown> } }} options.agent
 * @param {import('../store/runs.mjs').Runs} options.runs
 */
export function mountMcp(app, { agent, runs }) {
  app.all('/mcp', async (req, res) => {
    const server = createMcpServer(agent, runs);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    let closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      transport.close().catch(() => {});
      server.close().catch(() => {});
    };
    res.on('close', close);
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'internal error';
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message },
          id: null,
        });
      }
    }
  });
}
