import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MAX_BUFFER = 10 * 1024 * 1024;

/**
 * @param {string} cwd
 */
export function createSh(cwd) {
  /**
   * @param {string} cmd
   * @param {string[]} [args]
   * @param {{ input?: string, timeoutMs?: number, env?: Record<string, string | undefined> }} [options]
   */
  return async function sh(cmd, args = [], { input, timeoutMs = 120_000, env } = {}) {
    const childEnv = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      LANG: process.env.LANG,
      ...env,
    };

    try {
      const { stdout, stderr } = await execFileAsync(cmd, args, {
        cwd,
        env: childEnv,
        maxBuffer: MAX_BUFFER,
        timeout: timeoutMs,
        input,
        shell: false,
      });
      return {
        code: 0,
        stdout: stdout?.toString() ?? '',
        stderr: stderr?.toString() ?? '',
      };
    } catch (err) {
      const error = /** @type {NodeJS.ErrnoException & { stdout?: Buffer, stderr?: Buffer, killed?: boolean, signal?: string, timedOut?: boolean, code?: number | string }} */ (err);
      if (error.timedOut || (error.killed && error.signal != null)) {
        throw new Error('sh timeout');
      }
      if (typeof error.code === 'number') {
        return {
          code: error.code,
          stdout: error.stdout?.toString() ?? '',
          stderr: error.stderr?.toString() ?? '',
        };
      }
      throw err;
    }
  };
}