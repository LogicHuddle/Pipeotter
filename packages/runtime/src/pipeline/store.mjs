import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** @typedef {import('../store/runs.mjs').Run['usage']} Usage */

/**
 * @typedef {Object} StepRun
 * @property {string} id
 * @property {string} agent
 * @property {import('./load.mjs').Step['kind']} kind
 * @property {string | null} name The skill or workflow.
 * @property {'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped'} status
 * @property {boolean} [inLine] Whether its agent run still waits for the agent to be free. The step is `running` meanwhile.
 * @property {string | null} runId The agent run of the current attempt.
 * @property {string[]} attempts Every run id used for this step, the current one last. Without those of reviews.
 * @property {string | null} [reviewId] The agent run of the review that is open, or that ended last.
 * @property {string[]} [reviewRuns] Every run id used to review this step.
 * @property {boolean} [reviewing] Whether the reviewer is at work, or in line for it.
 * @property {Array<{ runId: string, reviewId: string, at: string, passed: boolean, notes: string, output: * }>} [reviews]
 *   The rounds since the step was last started, oldest first. `output` is the work that was judged.
 * @property {{ runId: string, passed: boolean, output: * } | null} [verdict]
 *   What a check said last, with its output, or a review that gave no round, with the work. Not about any other output.
 * @property {*} input The step's input with all references filled in.
 * @property {*} output
 * @property {{ code: string, message: string } | null} error
 * @property {(NonNullable<import('../store/runs.mjs').Run['waiting']> & { id: string }) | null} waiting The open question; `id` is new for each.
 * @property {Usage} usage Of all attempts and reviews together.
 * @property {string | null} startedAt When the agent first worked on the current attempt, or the approval was asked for. Null while a new attempt is in line. Reviews, and work done again after one, belong to the same attempt here.
 * @property {string | null} finishedAt
 * @property {Array<{ at: string, by: 'run' | 'you', output: *, runId: string | null }>} [versions] Oldest first.
 * @property {number} [version] Place of the current output in `versions`.
 * @property {string | null} [basis] Stands for what the output was made from.
 * @property {boolean} [changed] Whether that is different now.
 * @property {boolean} [hold] Left out of what the run does now.
 * @property {{ text: string, previous: *, from: string } | null} [note] Why the step was sent back.
 * @property {number} [sentBack] How often this step has sent work back.
 * @property {Array<{ question: string, answer: string }>} [talk] What the agent asked and was told.
 */

/**
 * @typedef {Object} PipelineRun
 * @property {string} id
 * @property {string} pipeline
 * @property {import('./load.mjs').Pipeline} definition The pipeline as it was when submitted.
 * @property {Record<string, string>} input
 * @property {'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped'} status
 * @property {StepRun[]} steps
 * @property {*} output
 * @property {{ code: string, message: string } | null} error
 * @property {Usage} usage Of all steps together.
 * @property {'person' | 'schedule'} startedBy
 * @property {string} createdAt
 * @property {string} updatedAt
 */

/** @typedef {ReturnType<typeof openPipelineStore>} PipelineStore */

/** Statuses of a run that nothing works on. */
export const ENDED = new Set(['done', 'failed', 'stopped']);

const VERSION = 2; // 2: runs can be stopped, and have steps that version 1 does not know.
const TABLES = `
CREATE TABLE IF NOT EXISTS pipeline_runs (
  id          TEXT PRIMARY KEY,
  seq         INTEGER NOT NULL,            -- monotonic submit order
  pipeline    TEXT NOT NULL,               -- name
  definition  TEXT NOT NULL,               -- JSON
  input       TEXT NOT NULL,               -- JSON
  status      TEXT NOT NULL,               -- queued | running | waiting | done | failed | stopped
  steps       TEXT NOT NULL,               -- JSON
  output      TEXT,                        -- JSON or NULL
  error       TEXT,                        -- JSON { code, message } or NULL
  created_at  TEXT NOT NULL,               -- ISO 8601
  updated_at  TEXT NOT NULL,
  started_by  TEXT                         -- 'schedule'; 'person' or NULL for a person
);
CREATE TABLE IF NOT EXISTS paused_schedules (
  pipeline    TEXT PRIMARY KEY             -- name
);
`;

/**
 * @param {Usage[]} usages
 * @returns {Usage}
 */
export function sumUsage(usages) {
  const total = { costUsd: 0, tokens: 0, steps: 0, elapsedMs: 0 };
  for (const usage of usages) {
    total.costUsd += usage.costUsd;
    total.tokens += usage.tokens;
    total.steps += usage.steps;
    total.elapsedMs += usage.elapsedMs;
  }
  return total;
}

/** @param {unknown} value */
function toJson(value) {
  return value === undefined || value === null ? null : JSON.stringify(value);
}

/** @param {string | null} text */
function fromJson(text) {
  return text === null ? null : JSON.parse(text);
}

/**
 * @param {*} row
 * @returns {PipelineRun}
 */
function toRun(row) {
  /** @type {StepRun[]} */
  const steps = JSON.parse(row.steps);
  return {
    id: row.id,
    pipeline: row.pipeline,
    definition: JSON.parse(row.definition),
    input: JSON.parse(row.input),
    status: row.status,
    steps,
    output: fromJson(row.output),
    error: fromJson(row.error),
    usage: sumUsage(steps.map((step) => step.usage)),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    startedBy: row.started_by === 'schedule' ? 'schedule' : 'person',
  };
}

/**
 * Create the tables, or refuse a database that this version may not understand.
 * @param {DatabaseSync} db
 * @param {string} dbPath
 */
function prepareTables(db, dbPath) {
  const version = Number(db.prepare('PRAGMA user_version').get()?.user_version);
  if (version > VERSION) {
    throw new Error(
      `${dbPath} was made by a newer Pipeotter (version ${version}, this one knows ${VERSION}). Update Pipeotter to open it.`,
    );
  }
  db.exec('PRAGMA journal_mode=WAL;');
  db.exec(TABLES);
  // Since schedules. An earlier Pipeotter leaves it out, so it may be NULL and needs no new version.
  const columns = db.prepare('PRAGMA table_info(pipeline_runs)').all().map((column) => column.name);
  if (!columns.includes('started_by')) db.exec('ALTER TABLE pipeline_runs ADD COLUMN started_by TEXT');
  if (version < VERSION) db.exec(`PRAGMA user_version = ${VERSION}`);
}

/**
 * Open the pipeline history, creating the file and its folder if needed.
 * @param {string} dbPath
 */
export function openPipelineStore(dbPath) {
  if (dbPath !== ':memory:') fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const db = new DatabaseSync(dbPath);
  try {
    prepareTables(db, dbPath);
  } catch (err) {
    db.close();
    throw err;
  }

  const insertRun = db.prepare(`
    INSERT INTO pipeline_runs (
      id, seq, pipeline, definition, input, status, steps, output, error, created_at, updated_at, started_by
    ) VALUES (?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM pipeline_runs), ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const saveRun = db.prepare(
    'UPDATE pipeline_runs SET definition = ?, input = ?, status = ?, steps = ?, output = ?, error = ?, updated_at = ? WHERE id = ?',
  );
  const byId = db.prepare('SELECT * FROM pipeline_runs WHERE id = ?');
  const newest = db.prepare('SELECT * FROM pipeline_runs ORDER BY seq DESC LIMIT ?');
  const unfinishedRuns = db.prepare(
    "SELECT * FROM pipeline_runs WHERE status NOT IN ('done', 'failed', 'stopped') ORDER BY status = 'queued', seq",
  );
  const lastScheduled = db.prepare(
    "SELECT status FROM pipeline_runs WHERE pipeline = ? AND started_by = 'schedule' ORDER BY seq DESC LIMIT 1",
  );
  const scheduledIn = db.prepare(
    "SELECT 1 FROM pipeline_runs WHERE pipeline = ? AND started_by = 'schedule' AND created_at >= ? AND created_at < ? LIMIT 1",
  );
  const pausedNames = db.prepare('SELECT pipeline FROM paused_schedules');
  const pause = db.prepare('INSERT OR IGNORE INTO paused_schedules (pipeline) VALUES (?)');
  const resume = db.prepare('DELETE FROM paused_schedules WHERE pipeline = ?');

  return {
    /** @param {Omit<PipelineRun, 'usage'>} run */
    insert(run) {
      insertRun.run(
        run.id,
        run.pipeline,
        JSON.stringify(run.definition),
        JSON.stringify(run.input),
        run.status,
        JSON.stringify(run.steps),
        toJson(run.output),
        toJson(run.error),
        run.createdAt,
        run.updatedAt,
        run.startedBy,
      );
    },

    /**
     * Save what changes while a run is worked on.
     * @param {PipelineRun} run
     */
    save(run) {
      saveRun.run(
        JSON.stringify(run.definition),
        JSON.stringify(run.input),
        run.status,
        JSON.stringify(run.steps),
        toJson(run.output),
        toJson(run.error),
        run.updatedAt,
        run.id,
      );
    },

    /**
     * @param {string} id
     * @returns {PipelineRun | null}
     */
    get(id) {
      const row = byId.get(id);
      return row ? toRun(row) : null;
    },

    /**
     * @param {number} [limit]
     * @returns {PipelineRun[]} Newest first.
     */
    list(limit = 50) {
      return newest.all(limit).map(toRun);
    },

    /** @returns {PipelineRun[]} In the order to continue them: started ones first. */
    unfinished() {
      return unfinishedRuns.all().map(toRun);
    },

    /**
     * Whether the last run that a schedule started for this pipeline is unfinished.
     * @param {string} pipeline
     */
    scheduledRunOpen(pipeline) {
      const row = lastScheduled.get(pipeline);
      return row !== undefined && !ENDED.has(String(row.status));
    },

    /**
     * Whether a schedule started a run of this pipeline in this time.
     * @param {string} pipeline
     * @param {number} from
     * @param {number} to Itself not in it.
     */
    scheduledBetween(pipeline, from, to) {
      return scheduledIn.get(pipeline, new Date(from).toISOString(), new Date(to).toISOString()) !== undefined;
    },

    /** @returns {string[]} The pipelines whose schedule is paused. */
    pausedSchedules() {
      return pausedNames.all().map((row) => String(row.pipeline));
    },

    /**
     * @param {string} pipeline
     * @param {boolean} paused
     */
    pauseSchedule(pipeline, paused) {
      (paused ? pause : resume).run(pipeline);
    },

    close() {
      db.close();
    },
  };
}
