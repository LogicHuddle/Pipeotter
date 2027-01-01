import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isProject } from '@pipeotter/runtime/internal';

const bin = fileURLToPath(new URL('../../bin/pipeotter.mjs', import.meta.url));

/**
 * Restart `pipeotter start` when tools, skills, workflows, or AGENT.md change; in
 * a project, its agents, pipelines or config. Never its data, which runs write.
 * @param {string} dir
 * @returns {Promise<number>}
 */
export async function devCommand(dir) {
  const watched = (await isProject(dir))
    ? ['agents', 'pipelines', 'pipeotter.config.mjs'].filter((name) => existsSync(path.join(dir, name)))
    : ['tools', 'skills', 'workflows', 'AGENT.md'];
  const args = [
    ...watched.map((name) => `--watch-path=${path.join(dir, name)}`),
    bin,
    'start',
    '--dir',
    dir,
  ];
  return new Promise((resolve) => {
    const child = spawn(process.execPath, args, {
      stdio: 'inherit',
      detached: true,
    });
    let settled = false;
    const finish = (code) => {
      if (settled) return;
      settled = true;
      process.off('SIGINT', onSigint);
      process.off('SIGTERM', onSigterm);
      resolve(code);
    };
    /**
     * @param {NodeJS.Signals} signal
     */
    const stop = (signal) => {
      if (!child.pid) return;
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // The watcher has already exited.
        }
      }
    };
    const onSigint = () => stop('SIGINT');
    const onSigterm = () => stop('SIGTERM');
    process.on('SIGINT', onSigint);
    process.on('SIGTERM', onSigterm);
    child.on('error', (err) => {
      console.error(err instanceof Error ? err.message : String(err));
      finish(1);
    });
    child.on('exit', (code, signal) => {
      if (signal === 'SIGINT' || signal === 'SIGTERM') finish(0);
      else finish(code ?? 1);
    });
  });
}
