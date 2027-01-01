import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  createEventLog,
  isProject,
  loadAgent,
  readRuns,
} from '@pipeotter/runtime/internal';

/**
 * @param {number} n
 * @returns {string}
 */
function money(n) {
  return `$${n.toFixed(4)}`;
}

/**
 * @param {string} iso
 * @returns {string} local HH:MM:SS
 */
function clock(iso) {
  const d = new Date(iso);
  const pad = (/** @type {number} */ v) => String(v).padStart(2, '0');
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * @param {{ schedule: string | null, input: any }} run
 * @returns {string}
 */
function lastColumn(run) {
  if (run.schedule) return run.schedule;
  const input = run.input;
  if (input && typeof input === 'object' && typeof input.text === 'string') {
    return input.text.replace(/\s+/g, ' ').slice(0, 60);
  }
  return '';
}

/**
 * `pipeotter runs [id]`. Opens the database read-only (never creates it), so it is
 * safe while the agent is running (SQLite WAL).
 * @param {{ dir: string, id?: string, jobs?: boolean, limit?: number }} opts
 * @returns {Promise<number>}
 */
export async function runsCommand({ dir, id, jobs = false, limit = 50 }) {
  // A project keeps the history of its steps in data/, not in the agent folders.
  if (await isProject(dir)) {
    console.error('pipeline runs are shown on the page. Open it with: pipeotter start');
    return 1;
  }
  const { config } = await loadAgent(dir);
  const benchDir = path.resolve(dir, String(config.benchDir));
  const dbPath = path.resolve(dir, String(config.storePath));
  if (!fs.existsSync(dbPath)) {
    console.log(`✗ no runs yet (${dbPath} not found)`);
    return 1;
  }
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const version = Number(db.prepare('PRAGMA user_version').get()?.user_version ?? 0);
    if (version < 2) {
      console.log(`✗ ${dbPath} uses an older schema (v${version}); start the agent once to upgrade it`);
      return 1;
    }
    const store = { db, close() {} };
    const reader = readRuns(store);

    if (id !== undefined) {
      const run = reader.get(id);
      if (!run) {
        console.log(`✗ unknown run ${id}`);
        return 1;
      }
      const exists = fs.existsSync(path.join(benchDir, run.folder));
      const u = run.usage;
      console.log(`run       ${run.id}`);
      console.log(`status    ${run.status}`);
      console.log(`source    ${run.source}`);
      console.log(`schedule  ${run.schedule ?? '-'}`);
      console.log(
        `usage     ${money(u.costUsd)} ${u.tokens} tokens ${u.steps} steps ${u.elapsedMs} ms`,
      );
      console.log(`folder    ${run.folder} (${exists ? 'exists' : 'gone'})`);
      if (run.error) console.log(`error     ${run.error.code}: ${run.error.message}`);
      console.log(`output    ${JSON.stringify(run.output ?? null, null, 2)}`);
      for (const event of createEventLog(store).list(run.id)) {
        if (event.type === 'thinking') continue;
        const what = event.tool ?? event.status ?? '';
        const cost = typeof event.costUsd === 'number' ? money(event.costUsd) : '';
        console.log(`${event.type} ${what} ${cost}`.trimEnd());
      }
      return 0;
    }

    const list = reader.list({ limit, source: jobs ? 'jobs' : undefined });
    let sum = 0;
    for (const run of list) {
      sum += run.usage.costUsd;
      const label = run.name ?? run.kind;
      console.log(
        `${clock(run.createdAt)} ${run.status.padEnd(7)} ${label.padEnd(12)} ${money(run.usage.costUsd)} ${run.folder} ${lastColumn(run)}`.trimEnd(),
      );
    }
    console.log(`total  ${list.length} runs  ${money(sum)}`);
    return 0;
  } finally {
    db.close();
  }
}
