import { spawn } from 'node:child_process';
import path from 'node:path';
import { createFiles } from 'create-pipeotter';

/**
 * @param {string} cwd
 * @returns {Promise<boolean>} did it work
 */
function npmInstall(cwd) {
  return new Promise((resolve) => {
    // On Windows npm is a script, which needs a shell.
    const child = spawn('npm', ['install', '--no-audit', '--no-fund'], {
      cwd,
      stdio: 'inherit',
      shell: process.platform === 'win32',
    });
    child.on('error', () => resolve(false));
    child.on('exit', (code) => resolve(code === 0));
  });
}

/**
 * Make a new project, or a single agent, and install it.
 * @param {{ parent: string, name: string, agent: boolean }} opts
 * @returns {Promise<number>}
 */
export async function createCommand({ parent, name, agent }) {
  const target = await createFiles({ parent, name, agent });
  const folder = path.resolve(name) === target ? name : target;
  console.log(`Installing ${name}. This can take a minute.`);
  if (!(await npmInstall(target))) {
    console.error(`${name} was made, but npm install failed. To try again:\n  cd ${folder}\n  npm install`);
    return 1;
  }
  // Started with npx, there may be no `pipeotter` command to type.
  const command = process.env.npm_command === 'exec' ? 'npx pipeotter' : 'pipeotter';
  console.log(`\n${name} is ready.\nNext:\n  cd ${folder}\n  ${command} doctor\n  ${command} dev`);
  return 0;
}
