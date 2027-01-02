import { randomUUID } from 'node:crypto';
import { QueueFullError } from '../errors.mjs';

/**
 * @typedef {import('./db.mjs').Store} Store
 */

/**
 * @typedef {'chat' | 'api' | 'cli' | 'mcp' | 'schedule' | 'pipeline'} RunSource
 */

/** @type {ReadonlySet<string>} */
export const RUN_SOURCES = new Set(['chat', 'api', 'cli', 'mcp', 'schedule', 'pipeline']);

// The id becomes a folder name (`jobs/<id>`), so nothing but a UUID is safe.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @typedef {object} Run
 * @property {string} id
 * @property {string} kind
 * @property {string | null} name
 * @property {object} input
 * @property {string | null} chatId
 * @property {RunSource} source
 * @property {string | null} schedule
 * @property {{ costUsd: number, tokens: number, steps: number, elapsedMs: number }} usage
 * @property {string} folder  `chats/<chatId>` or `jobs/<id>`
 * @property {'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'paused'} status
 * @property {{ kind: string, question: string, payload: * } | null} waiting
 * @property {*} output
 * @property {{ code: string, message: string } | null} error
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/**
 * @typedef {Run & { caps: object | null, session: string | null }} ExecRun
 */

/**
 * @typedef {object} RunCtl
 * @property {(spec: { kind: string, question: string, payload?: * }) => Promise<*>} waitFor
 * @property {(sessionId: string | null) => void} setSession
 * @property {(snapshot: object) => void} saveCaps
 * @property {(event: object) => void} emit
 * @property {AbortSignal} signal
 */

/**
 * @typedef {object} RunResult
 * @property {string} status
 * @property {*} [output]
 * @property {{ code: string, message: string } | null} [error]
 */

/**
 * @typedef {object} Runs
 * @property {(req: { kind: string, name?: string | null, input?: object, chatId?: string | null, source: RunSource, schedule?: string | null, id?: string }) => { id: string }} submit
 * @property {(id: string, value: *) => void} answer
 * @property {(id: string) => void} cancel End a run that is not over. It fails with the code `stopped`.
 * @property {(id: string) => Run | null} get
 * @property {(opts?: { limit?: number, source?: RunSource | 'jobs' }) => Run[]} list
 * @property {(type: string, fn: (payload: *) => void) => void} on
 * @property {() => void} resumeAll
 * @property {() => void} stop Call before closing the store.
 */

/**
 * @typedef {object} Logger
 * @property {(msg: string, fields?: object) => void} [error]
 * @property {(msg: string, fields?: object) => void} [warn]
 * @property {(msg: string, fields?: object) => void} [info]
 * @property {(msg: string, fields?: object) => void} [debug]
 */

/**
 * @param {string | null | undefined} text
 * @returns {*}
 */
function parseJson(text) {
  if (text === null || text === undefined) return null;
  return JSON.parse(text);
}

/**
 * @param {*} row
 * @returns {Run}
 */
function toApi(row) {
  const caps = parseJson(row.caps);
  return {
    id: row.id,
    kind: row.kind,
    name: row.name ?? null,
    input: JSON.parse(row.input),
    chatId: row.chat_id ?? null,
    source: row.source,
    schedule: row.schedule ?? null,
    usage: {
      costUsd: Number(caps?.costUsd ?? 0),
      tokens: Number(caps?.tokens ?? 0),
      steps: Number(caps?.iterations ?? 0),
      elapsedMs: Number(caps?.elapsedMs ?? 0),
    },
    folder: row.chat_id ? `chats/${row.chat_id}` : `jobs/${row.id}`,
    status: row.status,
    waiting: parseJson(row.waiting),
    output: parseJson(row.output),
    error: parseJson(row.error),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Read-only view of the runs table. Starts no queue and writes nothing, so a
 * second process can use it beside a running agent.
 * @param {{ db: import('node:sqlite').DatabaseSync }} store
 * @returns {{ get: (id: string) => Run | null, list: (opts?: { limit?: number, source?: RunSource | 'jobs' }) => Run[] }}
 */
export function readRuns(store) {
  const db = store.db;
  const byId = db.prepare('SELECT * FROM runs WHERE id = ?');
  const listStmt = db.prepare('SELECT * FROM runs ORDER BY seq DESC LIMIT ?');
  const listBySource = db.prepare('SELECT * FROM runs WHERE source = ? ORDER BY seq DESC LIMIT ?');
  const listJobs = db.prepare(
    "SELECT * FROM runs WHERE source != 'chat' ORDER BY seq DESC LIMIT ?",
  );
  return {
    get(id) {
      const row = byId.get(id);
      return row ? toApi(row) : null;
    },
    list({ limit = 50, source } = {}) {
      let rows;
      if (source === undefined) rows = listStmt.all(limit);
      else if (source === 'jobs') rows = listJobs.all(limit);
      else rows = listBySource.all(source, limit);
      return rows.map(toApi);
    },
  };
}

/**
 * @param {*} row
 * @returns {ExecRun}
 */
function toExec(row) {
  return {
    ...toApi(row),
    caps: parseJson(row.caps),
    session: row.session ?? null,
  };
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function errorMessage(err) {
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * @param {unknown} value
 * @returns {string | null}
 */
function jsonOrNull(value) {
  if (value === undefined || value === null) return null;
  return JSON.stringify(value);
}

/**
 * FIFO run queue. Only `running` rows count toward `concurrency`: a run that
 * is `waiting` for an answer frees its slot, and `answer()` resumes it
 * regardless of the limit. Only `queued` rows count toward `maxQueue`.
 * @param {{ store: Store, concurrency: number, maxQueue: number, execute: (run: ExecRun, ctl: RunCtl) => Promise<RunResult> | RunResult, log?: Logger }} opts
 * @returns {Runs}
 */
export function createRuns({ store, concurrency, maxQueue, execute, log }) {
  const db = store.db;
  /** @type {Map<string, (value: unknown) => void>} */
  const waiters = new Map();
  /** @type {Map<string, Array<(payload: *) => void>>} */
  const listeners = new Map();
  let pumping = false;
  let pumpQueued = false;
  /** Once true, nothing here touches the store again. */
  let stopped = false;
  /** @type {Map<string, AbortController>} Of the runs being executed. */
  const controllers = new Map();

  const countStatus = db.prepare('SELECT COUNT(*) AS n FROM runs WHERE status = ?');
  const countRunningStmt = db.prepare("SELECT COUNT(*) AS n FROM runs WHERE status = 'running'");
  const nextQueued = db.prepare(
    "SELECT * FROM runs WHERE status = 'queued' ORDER BY seq ASC LIMIT 1",
  );
  const byId = db.prepare('SELECT * FROM runs WHERE id = ?');
  const listStmt = db.prepare('SELECT * FROM runs ORDER BY seq DESC LIMIT ?');
  const listBySource = db.prepare('SELECT * FROM runs WHERE source = ? ORDER BY seq DESC LIMIT ?');
  const listJobs = db.prepare(
    "SELECT * FROM runs WHERE source != 'chat' ORDER BY seq DESC LIMIT ?",
  );
  const nextSeqStmt = db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM runs');
  const insertRun = db.prepare(`
    INSERT INTO runs (
      id, seq, kind, name, input, chat_id, source, schedule, status, waiting, output, error, caps, session, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'queued', NULL, NULL, NULL, NULL, NULL, ?, ?)
  `);
  const markRunning = db.prepare(
    "UPDATE runs SET status = 'running', waiting = NULL, updated_at = ? WHERE id = ?",
  );
  const markWaiting = db.prepare(
    "UPDATE runs SET status = 'waiting', waiting = ?, updated_at = ? WHERE id = ?",
  );
  const markFinished = db.prepare(
    'UPDATE runs SET status = ?, output = ?, error = ?, waiting = NULL, updated_at = ? WHERE id = ?',
  );
  const saveSession = db.prepare('UPDATE runs SET session = ?, updated_at = ? WHERE id = ?');
  const saveCapsStmt = db.prepare('UPDATE runs SET caps = ?, updated_at = ? WHERE id = ?');
  const requeueOne = db.prepare(
    "UPDATE runs SET status = 'queued', waiting = NULL, updated_at = ? WHERE id = ?",
  );
  const activeRows = db.prepare(
    "SELECT id FROM runs WHERE status IN ('running', 'waiting') ORDER BY seq",
  );

  function iso() {
    return new Date().toISOString();
  }

  /**
   * @param {string} id
   */
  function row(id) {
    return byId.get(id);
  }

  /**
   * @param {string} id
   */
  function notify(id) {
    const current = row(id);
    if (!current) return;
    const run = toApi(current);
    const fns = listeners.get('update');
    if (!fns) return;
    for (const fn of [...fns]) fn(run);
  }

  /**
   * @param {string} type
   * @param {*} payload
   */
  function emitTo(type, payload) {
    const fns = listeners.get(type);
    if (!fns) return;
    for (const fn of [...fns]) fn(payload);
  }

  function countQueued() {
    return countStatus.get('queued').n;
  }

  function countRunning() {
    return countRunningStmt.get().n;
  }

  /**
   * @param {string} id
   * @param {unknown} err
   */
  function failInternal(id, err) {
    if (stopped) return;
    const message = errorMessage(err);
    log?.error?.('run failed', { runId: id, message });
    finish(id, {
      status: 'failed',
      output: null,
      error: { code: 'internal', message },
    });
  }

  /**
   * @param {string} id
   * @param {RunResult | null | undefined} result
   */
  function finish(id, result) {
    // The row stays open, so `resumeAll` takes the run up again.
    if (stopped) return;
    const now = iso();
    markFinished.run(
      result?.status ?? 'failed',
      jsonOrNull(result?.output),
      jsonOrNull(result?.error),
      now,
      id,
    );
    waiters.delete(id);
    controllers.delete(id);
    notify(id);
    pump();
  }

  /**
   * @param {string} runId
   * @returns {RunCtl}
   */
  function createCtl(runId) {
    const controller = new AbortController();
    controllers.set(runId, controller);
    return {
      waitFor({ kind, question, payload = null }) {
        // Never answered: the run goes no further.
        if (stopped || controller.signal.aborted) return new Promise(() => {});
        return new Promise((resolve) => {
          waiters.set(runId, resolve);
          markWaiting.run(JSON.stringify({ kind, question, payload }), iso(), runId);
          notify(runId);
          pump();
        });
      },
      setSession(sessionId) {
        if (stopped || controller.signal.aborted) return;
        saveSession.run(sessionId, iso(), runId);
        notify(runId);
      },
      saveCaps(snapshot) {
        if (stopped || controller.signal.aborted) return;
        saveCapsStmt.run(JSON.stringify(snapshot), iso(), runId);
        notify(runId);
      },
      emit(event) {
        if (stopped) return;
        emitTo('emit', event);
      },
      signal: controller.signal,
    };
  }

  /**
   * @param {{ id: string }} queued
   */
  function start(queued) {
    const now = iso();
    markRunning.run(now, queued.id);
    notify(queued.id);
    const run = toExec(row(queued.id));
    const ctl = createCtl(queued.id);
    try {
      const result = execute(run, ctl);
      Promise.resolve(result).then(
        (value) => { if (!ctl.signal.aborted) finish(queued.id, value); },
        (err) => { if (!ctl.signal.aborted) failInternal(queued.id, err); },
      );
    } catch (err) {
      failInternal(queued.id, err);
    }
  }

  function pump() {
    if (pumping) {
      pumpQueued = true;
      return;
    }
    pumping = true;
    try {
      while (!stopped && countRunning() < concurrency) {
        const queued = nextQueued.get();
        if (!queued) break;
        start(queued);
      }
    } finally {
      pumping = false;
      if (pumpQueued) {
        pumpQueued = false;
        pump();
      }
    }
  }

  return {
    submit({ kind, name = null, input = {}, chatId = null, source, schedule = null, id }) {
      if (typeof source !== 'string' || !RUN_SOURCES.has(source)) {
        throw new TypeError('invalid source');
      }
      if (id !== undefined && (typeof id !== 'string' || !UUID.test(id))) {
        throw new TypeError('invalid id');
      }
      if (countQueued() >= maxQueue) {
        throw new QueueFullError();
      }
      const runId = id ?? randomUUID();
      const now = iso();
      const seq = nextSeqStmt.get().seq;
      insertRun.run(runId, seq, kind, name, JSON.stringify(input), chatId, source, schedule, now, now);
      notify(runId);
      pump();
      return { id: runId };
    },

    answer(id, value) {
      const current = row(id);
      const resolve = waiters.get(id);
      if (!current || current.status !== 'waiting' || !resolve) {
        throw new Error('not_waiting');
      }
      markRunning.run(iso(), id);
      waiters.delete(id);
      notify(id);
      resolve(value);
    },

    cancel(id) {
      const current = row(id);
      if (!current || !['queued', 'running', 'waiting'].includes(current.status)) return;
      controllers.get(id)?.abort();
      finish(id, { status: 'failed', output: null, error: { code: 'stopped', message: 'stopped by a person' } });
    },

    get(id) {
      const current = row(id);
      return current ? toApi(current) : null;
    },

    list({ limit = 50, source } = {}) {
      let rows;
      if (source === undefined) rows = listStmt.all(limit);
      else if (source === 'jobs') rows = listJobs.all(limit);
      else rows = listBySource.all(source, limit);
      return rows.map((item) => toApi(item));
    },

    on(type, fn) {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },

    stop() {
      stopped = true;
      for (const controller of controllers.values()) controller.abort();
    },

    resumeAll() {
      const now = iso();
      const rows = activeRows.all();
      for (const item of rows) {
        requeueOne.run(now, item.id);
        waiters.delete(item.id);
        notify(item.id);
      }
      pump();
    },
  };
}
