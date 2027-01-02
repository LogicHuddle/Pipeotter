import { readFileSync } from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { z } from 'zod';
import { isGone, listFiles } from '../bench/archive.mjs';
import { parseLimit, sendError } from '../http/server.mjs';
import { DRAFT } from './draft.mjs';
import { EXAMPLES } from './examples.mjs';
import { KINDS } from './load.mjs';
import { activityRuns } from './page/text.js';

const PAGE_DIR = fileURLToPath(new URL('./page', import.meta.url));
const pageHtml = readFileSync(path.join(PAGE_DIR, 'index.html'), 'utf8');

/** Files safe to open in the browser; anything else a step wrote only downloads. */
const INLINE = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.mp4', '.webm', '.mp3', '.wav', '.m4a']);

/** Status of the errors the pipeline runner throws, by their code. */
const RUNNER_ERRORS = {
  invalid_input: 400, unknown_run: 404, unknown_step: 404, unknown_version: 404,
  not_failed: 409, not_waiting: 409, stale_question: 409, run_busy: 409, not_running: 409, needs_earlier: 409, nothing_changed: 409,
};

/** The same for the errors of edits. */
const EDIT_ERRORS = {
  not_valid: 400, unknown_pipeline: 404, unknown_agent: 404, unknown_skill: 404,
  file_changed: 409, name_taken: 409, edit_by_hand: 409, not_writable: 409, undo_gone: 409, stopping: 503,
  draft_busy: 409, draft_stopped: 409, draft_failed: 502,
};

/** @param {unknown} value */
function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {import('./load.mjs').Project} project
 * @param {ReturnType<typeof import('./live.mjs').createLiveProject>} live
 * @param {ReturnType<typeof import('./clock.mjs').createProjectClock>} clock
 */
function describe(project, live, clock) {
  return {
    name: project.name,
    agents: [...project.agents].map(([name, agent]) => ({
      name,
      about: agent.identity,
      version: agent.version,
      model: String(agent.meta.brains.maker),
      reviewer: String(agent.meta.brains.checker),
      web: agent.meta.web === true,
      skills: [...agent.skills.values()].map(({ name: id, description, body, version, brains }) => ({
        name: id,
        description,
        about: body,
        version,
        model: String(brains.maker ?? agent.meta.brains.maker), // Its own checker never does the review of a step.
      })),
      workflows: [...agent.workflows].map(([id, { meta }]) => ({ name: id, description: meta.description ?? '' })),
    })),
    pipelines: [...project.pipelines.values()].map((pipeline) => ({
      ...pipeline,
      schedule: pipeline.schedule.length > 0 ? clock.state(pipeline.name) : null,
    })),
    versions: Object.fromEntries([...project.pipelines.keys()].map((name) => [name, project.sources.get(name)?.version])),
    problems: live.problems,
    undo: live.newest,
    examples: EXAMPLES.map(({ name, description }) => ({ name, description })),
  };
}

const text = z.string();
const WEB = z.boolean().optional();
const CHANGE = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('info'),
    description: text.optional(),
    output: text.optional(),
    input: z.array(z.strictObject({ name: text, label: text, was: text.optional() })).optional(),
  }),
  z.strictObject({
    type: z.literal('step'),
    id: text.nullable(),
    after: text.nullable().optional(),
    step: z.strictObject({
      id: text,
      agent: text,
      kind: z.enum(KINDS),
      name: text.nullable().optional(),
      input: z.unknown(),
      files: z.array(text).optional(),
      beside: z.boolean().optional(),
      mayAsk: z.boolean().optional(),
      review: z.boolean().optional(),
      backTo: text.optional(),
      tries: z.number().optional(),
      stage: text.optional(),
      icon: text.optional(),
      summary: text.optional(),
    }),
  }),
  z.strictObject({ type: z.literal('copy-step'), id: text }),
  z.strictObject({ type: z.literal('remove-step'), id: text }),
]);

/**
 * @param {unknown} value
 * @returns {import('./edit-text.mjs').Change}
 */
function readChange(value) {
  return readAs(CHANGE, 'change', value);
}

/**
 * @param {import('zod').ZodType} schema
 * @param {string} name
 * @param {unknown} value
 * @returns {any}
 */
function readAs(schema, name, value) {
  const read = schema.safeParse(value);
  if (read.success) return read.data;
  const [issue] = read.error.issues;
  throw Object.assign(new Error(`${[name, ...issue.path].join('.')}: ${issue.message}`), { code: 'not_valid' });
}

/** @param {import('express').Response} res */
function sendExpired(res) {
  sendError(res, 410, 'files_expired', 'files for this run have expired');
}

/**
 * HTTP API and page of a pipeline project. There is no login: it relies on the
 * guard (`http/guard.mjs`) that `startProject` puts before it, and on every POST
 * being JSON, which a page of another website cannot send here.
 * @param {object} options
 * @param {import('./load.mjs').Project} options.project
 * @param {ReturnType<typeof import('./live.mjs').createLiveProject>} options.live
 * @param {ReturnType<typeof import('./draft.mjs').createDrafter>} options.drafter
 * @param {Map<string, import('./runner.mjs').RunningAgent>} options.agents
 * @param {ReturnType<typeof import('./runner.mjs').createPipelineRunner>} options.runner
 * @param {ReturnType<typeof import('./clock.mjs').createProjectClock>} options.clock
 * @param {{ handler: (req: import('express').Request, res: import('express').Response) => void }} options.pulse
 * @param {import('../store/runs.mjs').Logger} [options.log]
 * @returns {import('express').Express}
 */
export function createProjectServer({ project, live, drafter, agents, runner, clock, pulse, log }) {
  const app = express();
  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    // Not `req.is`, which has no answer for a request without a body.
    const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (req.method === 'POST' && type !== 'application/json') {
      sendError(res, 415, 'json_only', 'the content type must be application/json');
      return;
    }
    next();
  });
  app.use(express.json({ limit: '1mb' }));

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  function findRun(req, res) {
    const run = runner.get(req.params.id);
    if (!run) sendError(res, 404, 'unknown_run', `unknown run: ${req.params.id}`);
    return run;
  }

  /**
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  function findStep(req, res) {
    const run = findRun(req, res);
    return run && stepOf(run, req, res);
  }

  /**
   * @param {import('./store.mjs').PipelineRun} run
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   */
  function stepOf(run, req, res) {
    const step = run.steps.find((item) => item.id === req.params.step);
    if (!step) sendError(res, 404, 'unknown_step', `unknown step: ${req.params.step}`);
    return step ?? null;
  }

  /**
   * The folder of a step's current agent run and the files in it.
   * @param {import('./store.mjs').StepRun} step
   * @returns {Promise<{ dir: string, files: Array<{ path: string, size: number }> } | null>}
   *   Null once the files have expired.
   */
  async function stepFiles({ agent: name, runId }) {
    const none = { dir: '', files: [] };
    if (!runId) return none;
    const agent = agents.get(name);
    if (!agent) return null;
    try {
      const root = await fsp.realpath(agent.benchRoot);
      const dir = await fsp.realpath(path.join(root, 'jobs', runId));
      // A run folder swapped for a link must not lead out of the bench.
      if (!dir.startsWith(root + path.sep)) return null;
      return { dir, files: await listFiles(dir) };
    } catch (err) {
      if (!isGone(err)) throw err;
      // An agent run that is still open may not have made its folder yet.
      const status = agent.runs.get(runId)?.status;
      return ['done', 'failed', 'paused'].includes(String(status)) ? null : none;
    }
  }

  app.get('/', (_req, res) => {
    res.status(200).type('html').send(pageHtml);
  });

  app.use('/page', express.static(PAGE_DIR, { index: false, redirect: false }));

  app.get('/api/project', (_req, res) => {
    res.status(200).json(describe(project, live, clock));
  });

  /**
   * @param {import('express').Request} req
   * @param {string[]} names
   * @returns {string[]} The values of these keys of the body, which must be text.
   */
  function texts(req, ...names) {
    return names.map((name) => {
      const value = req.body?.[name];
      if (typeof value !== 'string') throw Object.assign(new Error(`${name} must be text`), { code: 'not_valid' });
      return value;
    });
  }

  /**
   * @param {import('express').Response} res
   * @param {object} [more]
   */
  function sendEdited(res, more) {
    res.status(200).json({ ok: true, ...more, project: describe(project, live, clock) });
  }

  app.post('/api/pipelines', async (req, res) => {
    const { name = null, copyOf } = req.body ?? {};
    if (copyOf !== undefined) texts(req, 'copyOf');
    const made = await live.addPipeline(name, copyOf);
    sendEdited(res, { name: made.name });
  });

  app.post('/api/pipelines/:name/change', async (req, res) => {
    const [version] = texts(req, 'version');
    const change = readChange(req.body.change);
    const { allowed } = await live.changePipeline(req.params.name, version, change);
    sendEdited(res, { allowed });
  });

  app.post('/api/pipelines/:name/delete', async (req, res) => {
    const [version] = texts(req, 'version');
    await live.removePipeline(req.params.name, version);
    sendEdited(res);
  });

  // Kept beside the history: the file stays as it is.
  app.post('/api/pipelines/:name/schedule', (req, res) => {
    const { name } = req.params;
    const paused = req.body?.paused;
    const pipeline = project.pipelines.get(name);
    if (typeof paused !== 'boolean') sendError(res, 400, 'invalid_body', 'paused must be true or false');
    else if (!pipeline) sendError(res, 404, 'unknown_pipeline', `unknown pipeline: ${name}`);
    else if (pipeline.schedule.length === 0) sendError(res, 409, 'no_schedule', `the pipeline "${name}" has no schedule`);
    else {
      if (paused) clock.pause(name);
      else clock.resume(name);
      sendEdited(res);
    }
  });

  app.post('/api/agents', async (req, res) => {
    const [name, text] = texts(req, 'name', 'text');
    await live.addAgent(name, text, readAs(WEB, 'web', req.body.web));
    sendEdited(res);
  });

  app.post('/api/agents/:name/text', async (req, res) => {
    const [version, text] = texts(req, 'version', 'text');
    await live.changeText(req.params.name, null, version, text, readAs(WEB, 'web', req.body.web));
    sendEdited(res);
  });

  app.post('/api/agents/:name/skills/:skill/text', async (req, res) => {
    const [version, text] = texts(req, 'version', 'text');
    await live.changeText(req.params.name, req.params.skill, version, text);
    sendEdited(res);
  });

  // Costs money, except for an example. Saves nothing.
  app.post('/api/drafts', async (req, res) => {
    const { example, previous, notes } = req.body ?? {};
    if (example !== undefined) {
      const found = EXAMPLES.find(({ name }) => name === example);
      if (!found) {
        sendError(res, 404, 'unknown_example', `unknown example: ${example}`);
        return;
      }
      res.status(200).json({ draft: drafter.fit(found), costUsd: 0 });
      return;
    }
    const [job] = texts(req, 'text');
    if (job.trim() === '' || (notes !== undefined && typeof notes !== 'string')) {
      sendError(res, 400, 'invalid_body', 'text must say what the pipeline is for');
      return;
    }
    // Nobody waits for it any more once the page has gone.
    const gone = new AbortController();
    res.on('close', () => gone.abort());
    const made = await drafter.ask(
      { text: job, previous: previous === undefined ? undefined : readAs(DRAFT, 'previous', previous), notes },
      gone.signal,
    );
    res.status(200).json(made);
  });

  app.post('/api/drafts/save', async (req, res) => {
    const made = await live.addDraft(readAs(DRAFT, 'draft', req.body?.draft));
    sendEdited(res, { name: made.name });
  });

  app.post('/api/edits/:id/undo', async (req, res) => {
    await live.undo(req.params.id);
    sendEdited(res);
  });

  app.post('/api/pipelines/:name/runs', (req, res) => {
    const pipeline = project.pipelines.get(req.params.name);
    if (!pipeline) {
      sendError(res, 404, 'unknown_pipeline', `unknown pipeline: ${req.params.name}`);
      return;
    }
    if (!isObject(req.body)) {
      sendError(res, 400, 'invalid_body', 'body must be a JSON object');
      return;
    }
    const { input = {} } = req.body;
    res.status(202).json({ runId: runner.submit(pipeline, input).id });
  });

  app.get('/api/pipeline-runs', (req, res) => {
    res.status(200).json(runner.list(parseLimit(req.query.limit)));
  });

  app.get('/api/pipeline-runs/:id', (req, res) => {
    const run = findRun(req, res);
    if (run) res.status(200).json(run);
  });

  app.post('/api/pipeline-runs/:id/retry', (req, res) => {
    runner.retry(req.params.id);
    res.status(202).json({ ok: true });
  });

  /**
   * Pass a reply on to the step that waits for this kind of it.
   * @param {import('express').Request} req
   * @param {import('express').Response} res
   * @param {'signoff' | 'input' | 'approval'} kind
   * @param {unknown} value
   */
  function reply(req, res, kind, value) {
    const questionId = req.body?.questionId;
    if (typeof questionId !== 'string') {
      sendError(res, 400, 'invalid_body', 'questionId must be the id of the question that is answered');
      return;
    }
    const run = findRun(req, res);
    if (!run) return;
    const waiting = run.steps.filter((step) => step.status === 'waiting');
    const asked = waiting.find((step) => step.waiting?.id === questionId);
    // An unknown id is left to the runner, which says that the question is another one now.
    if (asked ? asked.waiting?.kind !== kind : !waiting.some((step) => step.waiting?.kind === kind)) {
      sendError(res, 409, 'not_waiting', `the run is not waiting for ${{ input: 'an answer', signoff: 'a sign-off', approval: 'an approval' }[kind]}`);
      return;
    }
    runner.answer(run.id, value, questionId);
    res.status(200).json({ ok: true });
  }

  app.post('/api/pipeline-runs/:id/signoff', (req, res) => {
    const decision = req.body?.decision;
    if (decision !== 'signed' && decision !== 'denied') {
      sendError(res, 400, 'invalid_body', 'decision must be "signed" or "denied"');
      return;
    }
    reply(req, res, 'signoff', decision);
  });

  app.post('/api/pipeline-runs/:id/answer', (req, res) => {
    const value = req.body?.value;
    if (value === undefined) {
      sendError(res, 400, 'invalid_body', 'value is required');
      return;
    }
    reply(req, res, 'input', value);
  });

  app.post('/api/pipeline-runs/:id/approval', (req, res) => {
    const { decision, note = '' } = req.body ?? {};
    if ((decision !== 'approved' && decision !== 'back') || typeof note !== 'string') {
      sendError(res, 400, 'invalid_body', 'decision must be "approved" or "back", and note must be text');
      return;
    }
    reply(req, res, 'approval', { decision, note: note.trim() });
  });

  app.post('/api/pipeline-runs/:id/stop', (req, res) => {
    runner.cancel(req.params.id);
    res.status(202).json({ ok: true });
  });

  app.post('/api/pipeline-runs/:id/rerun', (req, res) => {
    const { step, mode } = req.body ?? {};
    if (!['only', 'onward', 'changed'].includes(mode) || (mode !== 'changed' && typeof step !== 'string')) {
      sendError(res, 400, 'invalid_body', 'mode must be "only" or "onward" with a step, or "changed"');
      return;
    }
    runner.rerun(req.params.id, { step, mode });
    res.status(202).json({ ok: true });
  });

  app.post('/api/pipeline-runs/:id/update', (req, res) => {
    const run = findRun(req, res);
    if (!run) return;
    const pipeline = project.pipelines.get(run.pipeline);
    if (!pipeline) {
      sendError(res, 404, 'unknown_pipeline', `unknown pipeline: ${run.pipeline}`);
      return;
    }
    runner.update(run.id, pipeline);
    res.status(200).json({ ok: true });
  });

  app.post('/api/pipeline-runs/:id/steps/:step/output', (req, res) => {
    const { value } = req.body ?? {};
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
      sendError(res, 400, 'invalid_body', 'value must not be empty');
      return;
    }
    runner.setOutput(req.params.id, req.params.step, value);
    res.status(200).json({ ok: true });
  });

  app.post('/api/pipeline-runs/:id/steps/:step/version', (req, res) => {
    runner.useVersion(req.params.id, req.params.step, Number(req.body?.version));
    res.status(200).json({ ok: true });
  });

  app.post('/api/pipeline-runs/:id/steps/:step/accept', (req, res) => {
    runner.accept(req.params.id, req.params.step);
    res.status(202).json({ ok: true });
  });

  app.get('/api/pipeline-runs/:id/steps/:step/events', (req, res) => {
    const run = findRun(req, res);
    if (!run) return;
    const step = stepOf(run, req, res);
    if (!step) return;
    const definition = run.definition.steps[run.steps.indexOf(step)];
    const log = agents.get(step.agent)?.events;
    res.status(200).json({ events: activityRuns(definition, step).flatMap(({ runId }) => log?.list(runId) ?? []) });
  });

  app.get('/api/pipeline-runs/:id/steps/:step/files', async (req, res) => {
    const step = findStep(req, res);
    if (!step) return;
    const found = await stepFiles(step);
    if (!found) return sendExpired(res);
    res.status(200).json({ files: found.files });
  });

  app.get('/api/pipeline-runs/:id/steps/:step/file', async (req, res, next) => {
    const step = findStep(req, res);
    if (!step) return;
    const found = await stepFiles(step);
    if (!found) return sendExpired(res);
    // Only a listed path is served: the list has no links and nothing outside.
    const file = found.files.find((item) => item.path === req.query.path);
    if (!file) {
      sendError(res, 404, 'unknown_file', 'no such file');
      return;
    }
    const options = { root: found.dir, dotfiles: 'allow' };
    const done = (err) => {
      if (!err || res.headersSent) return;
      if (err.code === 'ENOENT') sendExpired(res);
      else if (err.status === 416) res.status(416).set(err.headers).end();
      else next(err);
    };
    if (INLINE.has(path.extname(file.path).toLowerCase())) {
      res.sendFile(file.path, { ...options, headers: { 'Content-Disposition': 'inline' } }, done);
    } else {
      res.download(file.path, path.basename(file.path), options, done);
    }
  });

  app.get('/api/pulse', (req, res) => {
    pulse.handler(req, res);
  });

  app.use((err, req, res, next) => {
    if (res.headersSent) {
      next(err);
      return;
    }
    // An agent that stopped waiting just now says so only in the message.
    const code = err?.message === 'not_waiting' ? 'not_waiting' : err?.code;
    if (Object.hasOwn(EDIT_ERRORS, code)) {
      res.status(EDIT_ERRORS[code]).json({ error: code, message: err.message, problems: err.problems ?? [err.message] });
      return;
    }
    if (Object.hasOwn(RUNNER_ERRORS, code)) {
      sendError(res, RUNNER_ERRORS[code], code, err.message);
      return;
    }
    const status = Number(err?.status || err?.statusCode || 500);
    if (status >= 400 && status < 500) {
      sendError(res, status, 'invalid_body', status === 413 ? 'body too large' : 'invalid request body');
      return;
    }
    log?.error?.('request failed', { method: req.method, path: req.path, message: String(err?.message ?? err) });
    sendError(res, 500, 'internal', 'internal error');
  });

  return app;
}
