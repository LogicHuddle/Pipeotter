/**
 * @typedef {import('./db.mjs').Store} Store
 */

const KEEP = 500;

/**
 * @typedef {object} EventLog
 * @property {(runId: string, event: Record<string, unknown>) => Record<string, unknown>} append
 * @property {(runId: string) => Record<string, unknown>[]} list
 */

/**
 * Persist pulse events. Each run keeps its newest 500 events.
 * `append` adds a per-run `seq` (starting at 1) and an ISO `at`.
 * @param {Store} store
 * @returns {EventLog}
 */
export function createEventLog(store) {
  const db = store.db;
  const nextSeq = db.prepare(
    'SELECT COALESCE(MAX(seq), 0) + 1 AS seq FROM events WHERE run_id = ?',
  );
  const insert = db.prepare('INSERT INTO events (run_id, seq, body) VALUES (?, ?, ?)');
  const older = db.prepare(
    'SELECT seq FROM events WHERE run_id = ? ORDER BY seq DESC LIMIT -1 OFFSET ?',
  );
  const remove = db.prepare('DELETE FROM events WHERE run_id = ? AND seq = ?');
  const readAll = db.prepare(
    'SELECT body FROM events WHERE run_id = ? ORDER BY seq ASC',
  );

  return {
    append(runId, event) {
      const seq = nextSeq.get(runId).seq;
      const stored = {
        ...event,
        seq,
        at: new Date().toISOString(),
      };
      insert.run(runId, seq, JSON.stringify(stored));
      for (const row of older.all(runId, KEEP)) {
        remove.run(runId, row.seq);
      }
      return stored;
    },

    list(runId) {
      return readAll.all(runId).map((row) => JSON.parse(row.body));
    },
  };
}
