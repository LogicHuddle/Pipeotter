import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import express from 'express';
import { listFiles, tarGz } from '../bench/archive.mjs';
import { QueueFullError } from '../errors.mjs';
import { RUN_SOURCES } from '../store/runs.mjs';
import { createGuard } from './guard.mjs';

const chatHtml = readFileSync(new URL('../chat/index.html', import.meta.url), 'utf8');

/**
 * @param {import('express').Response} res
 * @param {number} status
 * @param {string} code
 * @param {string} message
 */
export function sendError(res, status, code, message) {
  res.status(status).json({ error: code, message });
}

/**
 * First three zod issues, as `path: message` joined by `; `.
 * @param {unknown} error
 * @returns {string}
 */
function formatIssues(error) {
  const issues = /** @type {{ issues?: Array<{ path?: Array<string | number>, message?: string }> } | null} */ (
    error
  )?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues
      .slice(0, 3)
      .map((issue) => {
        const segments = (issue.path ?? []).map((part) => String(part)).join('.');
        const message = issue.message ?? 'invalid';
        return segments ? `${segments}: ${message}` : message;
      })
      .join('; ');
  }
  if (error instanceof Error && error.message) return error.message;
  return 'invalid input';
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isQueueFull(err) {
  if (err instanceof QueueFullError) return true;
  return Boolean(err && typeof err === 'object' && /** @type {{ code?: unknown }} */ (err).code === 'queue_full');
}

/** Values `GET /api/runs?source=` accepts: a run source, or `jobs` (everything but chat). */
const LIST_SOURCES = new Set([...RUN_SOURCES, 'jobs']);

const MAX_LIMIT = 1000;

/**
 * @param {unknown} value
 * @returns {number}
 */
export function parseLimit(value) {
  const raw = Array.isArray(value) ? value[0] : value;
  if (raw === undefined) return 50;
  const n = Number(raw);
  if (!Number.isInteger(n) || n <= 0) return 50;
  return Math.min(n, MAX_LIMIT);
}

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
 * @param {import('express').Response} res
 */
function sendChat(_req, res) {
  res.status(200).type('html').send(chatHtml);
}

/**
 * HTTP API for an agent. `/mcp` is mounted separately.
 * @param {object} options
 * @param {{ meta?: { name?: unknown }, skills?: { values: () => Iterable<unknown> }, workflows?: { get: (name: string) => unknown, values: () => Iterable<unknown> } }} options.agent
 * @param {import('../store/runs.mjs').Runs} options.runs
 * @param {{ handler: (req: import('express').Request, res: import('express').Response) => void }} options.pulse
 * @param {import('../core/recall.mjs').Recall} options.recall
 * @param {string} [options.benchRoot]  absolute bench root; enables the run file routes
 * @param {import('express').RequestHandler} [options.guard]  default: for a server on 127.0.0.1
 * @returns {import('express').Express}
 */
export function createServer({ agent, runs, pulse, recall, benchRoot, guard = createGuard() }) {
  const app = express();
  app.disable('x-powered-by');
  app.use(guard);
  app.use(express.json({ limit: '1mb' }));

  app.get('/api/agent', (_req, res) => {
    const name = typeof agent.meta?.name === 'string' ? agent.meta.name : '';
    const skills = valuesOf(agent.skills)
      .map((skill) => {
        const item = /** @type {{ name?: unknown, description?: unknown }} */ (skill);
        return {
          name: typeof item.name === 'string' ? item.name : '',
          description: typeof item.description === 'string' ? item.description : '',
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const workflows = valuesOf(agent.workflows)
      .map((workflow) => {
        const item = /** @type {{ meta?: { name?: unknown, description?: unknown, trigger?: { onRequest?: unknown, schedule?: unknown } } }} */ (
          workflow
        );
        const trigger = item.meta?.trigger ?? {};
        return {
          name: typeof item.meta?.name === 'string' ? item.meta.name : '',
          description: typeof item.meta?.description === 'string' ? item.meta.description : '',
          onRequest: trigger.onRequest !== false,
          schedule: trigger.schedule ?? null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    res.status(200).json({ name, skills, workflows });
  });

  app.post('/api/requests', (req, res) => {
    const body = req.body;
    const text = body && typeof body === 'object' ? /** @type {{ text?: unknown }} */ (body).text : undefined;
    if (typeof text !== 'string' || text.trim() === '') {
      sendError(res, 400, 'invalid_body', 'text is required');
      return;
    }
    const given = body && typeof body === 'object' ? /** @type {{ chatId?: unknown }} */ (body).chatId : undefined;
    let chatId;
    /** @type {'chat' | 'api'} */
    let source = 'chat';
    if (given === undefined || given === null) {
      chatId = randomUUID();
      source = 'api';
    } else if (typeof given !== 'string' || given.length === 0) {
      sendError(res, 400, 'invalid_body', 'chatId must be a string');
      return;
    } else if (!/^[A-Za-z0-9_-]{1,64}$/.test(given)) {
      sendError(res, 400, 'invalid_body', 'chatId must be 1-64 letters, digits, _ or -');
      return;
    } else {
      chatId = given;
    }
    const runId = enqueue(res, { kind: 'auto', input: { text }, chatId, source });
    if (!runId) return;
    res.status(202).json({ runId, chatId });
  });

  app.post('/api/workflows/:name', (req, res) => {
    const name = req.params.name;
    const workflow = agent.workflows?.get(name);
    if (!workflow) {
      sendError(res, 404, 'unknown_workflow', `unknown workflow: ${name}`);
      return;
    }
    const body = req.body;
    const raw = body && typeof body === 'object' ? /** @type {{ input?: unknown }} */ (body).input : undefined;
    const input = raw === undefined ? {} : raw;
    const schema = /** @type {{ meta?: { inputSchema?: { safeParse: (value: unknown) => { success: true, data: object } | { success: false, error: unknown } } } }} */ (
      workflow
    ).meta?.inputSchema;
    if (!schema || typeof schema.safeParse !== 'function') {
      sendError(res, 400, 'invalid_input', 'workflow input schema is missing');
      return;
    }
    const parsed = schema.safeParse(input);
    if (!parsed.success) {
      sendError(res, 400, 'invalid_input', formatIssues(parsed.error));
      return;
    }
    const runId = enqueue(res, {
      kind: 'workflow',
      name,
      input: parsed.data,
      chatId: null,
      source: 'api',
    });
    if (!runId) return;
    res.status(202).json({ runId });
  });

  app.get('/api/runs', (req, res) => {
    const rawSource = Array.isArray(req.query.source) ? req.query.source[0] : req.query.source;
    if (rawSource !== undefined && (typeof rawSource !== 'string' || !LIST_SOURCES.has(rawSource))) {
      sendError(res, 400, 'invalid_query', 'source must be one of chat, api, cli, mcp, schedule, pipeline, jobs');
      return;
    }
    const source = /** @type {import('../store/runs.mjs').RunSource | 'jobs' | undefined} */ (rawSource);
    res.status(200).json(runs.list({ limit: parseLimit(req.query.limit), source }));
  });

  app.get('/api/runs/:id', (req, res) => {
    const run = runs.get(req.params.id);
    if (!run) {
      sendError(res, 404, 'unknown_run', `unknown run: ${req.params.id}`);
      return;
    }
    res.status(200).json(run);
  });

  /**
   * Resolve a run's folder under the bench root, or answer the error. Both
   * paths are canonicalised so a symlinked folder or parent cannot escape.
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @returns {Promise<{ run: import('../store/runs.mjs').Run, dir: string } | null>}
   */
  async function runFolder(req, res) {
    const run = runs.get(req.params.id);
    const root = benchRoot ? path.resolve(benchRoot) : null;
    const dir = run && root ? path.resolve(root, run.folder) : null;
    if (!run || !root || !dir || !dir.startsWith(root + path.sep)) {
      sendError(res, 404, 'unknown_run', `unknown run: ${req.params.id}`);
      return null;
    }
    try {
      const realDir = await fsp.realpath(dir);
      const rel = path.relative(await fsp.realpath(root), realDir);
      if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) {
        sendError(res, 404, 'unknown_run', `unknown run: ${req.params.id}`);
        return null;
      }
      if (!(await fsp.stat(realDir)).isDirectory()) throw new Error('not a directory');
      return { run, dir: realDir };
    } catch {
      sendError(res, 410, 'files_expired', 'files for this run have expired');
      return null;
    }
  }

  app.get('/api/runs/:id/files', async (req, res) => {
    const found = await runFolder(req, res);
    if (!found) return;
    try {
      res.status(200).json({ files: await listFiles(found.dir) });
    } catch {
      sendError(res, 410, 'files_expired', 'files for this run have expired');
    }
  });

  app.get('/api/runs/:id/download', async (req, res) => {
    const found = await runFolder(req, res);
    if (!found) return;
    try {
      const body = await tarGz(found.dir);
      const label = String(found.run.name || found.run.kind).replace(/[^A-Za-z0-9._-]/g, '_');
      res.status(200);
      res.set('Content-Type', 'application/gzip');
      res.set('Content-Disposition', `attachment; filename="${label}-${found.run.id.slice(0, 8)}.tar.gz"`);
      res.send(body);
    } catch {
      sendError(res, 410, 'files_expired', 'files for this run have expired');
    }
  });

  app.post('/api/runs/:id/answer', (req, res) => {
    const value = req.body && typeof req.body === 'object' ? req.body.value : undefined;
    resolveWaiting(req, res, value);
  });

  app.post('/api/runs/:id/signoff', (req, res) => {
    const decision = req.body && typeof req.body === 'object' ? req.body.decision : undefined;
    if (decision !== 'signed' && decision !== 'denied') {
      sendError(res, 400, 'invalid_body', 'decision must be "signed" or "denied"');
      return;
    }
    resolveWaiting(req, res, decision);
  });

  app.get('/api/pulse', (req, res) => {
    pulse.handler(req, res);
  });

  app.get('/api/chats/:chatId', (req, res) => {
    res.status(200).json({ turns: recall.turns(req.params.chatId) });
  });

  app.get('/', sendChat);
  app.get('/chat', sendChat);

  app.use((err, _req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    const status = Number(err?.status || err?.statusCode || 500);
    if (err?.type === 'entity.parse.failed' || status === 400) {
      sendError(res, 400, 'invalid_body', 'invalid JSON');
      return;
    }
    if (status === 413) {
      sendError(res, 413, 'invalid_body', 'body too large');
      return;
    }
    sendError(res, 500, 'internal', 'internal error');
  });

  /**
   * @param {import('express').Response} res
   * @param {{ kind: string, name?: string | null, input?: object, chatId?: string | null, source: import('../store/runs.mjs').RunSource }} fields
   * @returns {string | null}
   */
  function enqueue(res, fields) {
    try {
      return runs.submit(fields).id;
    } catch (err) {
      if (isQueueFull(err)) {
        const message = err instanceof Error && err.message ? err.message : 'queue is full';
        sendError(res, 429, 'queue_full', message);
        return null;
      }
      throw err;
    }
  }

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {*} value
   */
  function resolveWaiting(req, res, value) {
    const id = req.params.id;
    const run = runs.get(id);
    if (!run) {
      sendError(res, 404, 'unknown_run', `unknown run: ${id}`);
      return;
    }
    if (run.status !== 'waiting') {
      sendError(res, 409, 'not_waiting', 'run is not waiting');
      return;
    }
    try {
      runs.answer(id, value);
    } catch (err) {
      if (err instanceof Error && err.message === 'not_waiting') {
        sendError(res, 409, 'not_waiting', 'run is not waiting');
        return;
      }
      throw err;
    }
    res.status(200).json({ ok: true });
  }

  return app;
}
