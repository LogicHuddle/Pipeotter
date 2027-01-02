import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SQLITE_BUSY = 5;

/**
 * Hold an exclusive lock on the file until it is released. The operating system
 * releases it when the process dies. Waits a moment for a process that is
 * stopping, as when `dev` restarts.
 * @param {string} file
 * @returns {() => void} Release the lock.
 */
export function lockProject(file) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=3000');
    db.exec('BEGIN EXCLUSIVE');
  } catch (err) {
    db.close();
    if (/** @type {{ errcode?: number }} */ (err).errcode !== SQLITE_BUSY) throw err;
    throw Object.assign(
      new Error('this project is already open in another Pipeotter. Use that one, or stop it first.'),
      { code: 'project_open' },
    );
  }
  return () => db.close();
}
