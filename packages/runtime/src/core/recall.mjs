/**
 * @typedef {import('../store/db.mjs').Store} Store
 */

/**
 * @typedef {object} RecallMemory
 * @property {string} text
 * @property {string} scope
 * @property {string} createdAt
 */

/**
 * @typedef {object} ChatTurn
 * @property {string} role
 * @property {string} text
 * @property {string} at
 */

/**
 * @typedef {object} Recall
 * @property {(entry: { scope: string, text: string }) => void} remember
 * @property {(query: string, options?: { scope?: string, limit?: number }) => RecallMemory[]} search
 * @property {(chatId: string, role: string, text: string) => void} addTurn
 * @property {(chatId: string, options?: { limit?: number }) => ChatTurn[]} turns
 */

/**
 * @param {string} query
 * @returns {string[]}
 */
function queryWords(query) {
  const words = String(query).match(/[a-zA-Z0-9]+/g);
  return words ?? [];
}

/**
 * @param {string[]} words
 * @returns {string | null}
 */
function ftsMatch(words) {
  if (words.length === 0) return null;
  return words.map((word) => `"${word}"`).join(' OR ');
}

/**
 * FTS5-backed memory and chat turn history.
 * @param {Store} store
 * @returns {Recall}
 */
export function createRecall(store) {
  const db = store.db;

  const insertRecall = db.prepare(
    'INSERT INTO recall(scope, text, created_at) VALUES (?, ?, ?)',
  );
  const searchAll = db.prepare(
    'SELECT text, scope, created_at AS createdAt FROM recall WHERE recall MATCH ? LIMIT ?',
  );
  const searchScoped = db.prepare(
    `SELECT text, scope, created_at AS createdAt FROM recall
     WHERE recall MATCH ? AND scope = ? LIMIT ?`,
  );
  const nextTurnSeq = db.prepare(
    'SELECT COALESCE(MAX(seq), -1) + 1 AS seq FROM chat_turns WHERE chat_id = ?',
  );
  const insertTurn = db.prepare(
    'INSERT INTO chat_turns(chat_id, seq, role, text, at) VALUES (?, ?, ?, ?, ?)',
  );
  const readTurnsDesc = db.prepare(
    'SELECT role, text, at FROM chat_turns WHERE chat_id = ? ORDER BY seq DESC LIMIT ?',
  );

  return {
    remember({ scope, text }) {
      insertRecall.run(scope, text, new Date().toISOString());
    },

    search(query, { scope, limit = 5 } = {}) {
      const match = ftsMatch(queryWords(query));
      if (match === null) return [];
      /** @type {RecallMemory[]} */
      const rows = scope
        ? searchScoped.all(match, scope, limit)
        : searchAll.all(match, limit);
      return rows.map((row) => ({
        text: row.text,
        scope: row.scope,
        createdAt: row.createdAt,
      }));
    },

    addTurn(chatId, role, text) {
      const { seq } = nextTurnSeq.get(chatId);
      insertTurn.run(chatId, seq, role, text, new Date().toISOString());
    },

    turns(chatId, { limit = 20 } = {}) {
      const rows = readTurnsDesc.all(chatId, limit);
      rows.reverse();
      return rows.map((row) => ({
        role: row.role,
        text: row.text,
        at: row.at,
      }));
    },
  };
}