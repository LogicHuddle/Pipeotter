import { JournalDivergence } from '../errors.mjs';

/**
 * @typedef {import('./db.mjs').Store} Store
 */

/**
 * @typedef {object} JournalEntry
 * @property {number} seq
 * @property {string} kind
 * @property {string} key
 * @property {*} value
 * @property {string} at
 */

/**
 * @typedef {object} Journal
 * @property {(kind: string, key: string) => { hit: true, value: * } | { hit: false }} replay
 * @property {(kind: string, key: string, value: *) => void} record
 * @property {() => JournalEntry[]} entries
 */

/**
 * Cursor over one run's journal. A new journal starts at seq 0 so a restarted
 * run replays recorded steps before appending new ones.
 * @param {Store} store
 * @param {string} runId
 * @returns {Journal}
 */
export function createJournal(store, runId) {
  const db = store.db;
  let cursor = 0;

  const readAt = db.prepare(
    'SELECT seq, kind, key, value, at FROM journal WHERE run_id = ? AND seq = ?',
  );
  const insert = db.prepare(
    'INSERT INTO journal (run_id, seq, kind, key, value, at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  const readAll = db.prepare(
    'SELECT seq, kind, key, value, at FROM journal WHERE run_id = ? ORDER BY seq ASC',
  );

  return {
    replay(kind, key) {
      const row = readAt.get(runId, cursor);
      if (!row) return { hit: false };
      const value = JSON.parse(row.value);
      if (row.kind !== kind || row.key !== key) {
        throw new JournalDivergence(
          { kind, key },
          { kind: row.kind, key: row.key, value },
        );
      }
      cursor += 1;
      return { hit: true, value };
    },

    record(kind, key, value) {
      insert.run(runId, cursor, kind, key, JSON.stringify(value), new Date().toISOString());
      cursor += 1;
    },

    entries() {
      return readAll.all(runId).map((row) => ({
        seq: row.seq,
        kind: row.kind,
        key: row.key,
        value: JSON.parse(row.value),
        at: row.at,
      }));
    },
  };
}
