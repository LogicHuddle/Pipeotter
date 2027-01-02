import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const cliDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const bin = path.join(cliDir, 'bin', 'pipeotter.mjs');

/** @param {import('node:test').TestContext} t */
async function tempDir(t) {
  const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'pipeotter-cli-create-')));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * An `npm` that notes where and how it was called, and then exits with `code`.
 * @param {string} dir
 * @param {number} [code]
 */
async function fakeNpm(dir, code = 0) {
  const folder = path.join(dir, 'fake-bin');
  await fs.mkdir(folder);
  const log = path.join(dir, 'npm.log');
  await fs.writeFile(path.join(folder, 'npm'), `#!/bin/sh\necho "$PWD $*" >> "${log}"\nexit ${code}\n`, { mode: 0o755 });
  return { folder, calls: () => fs.readFile(log, 'utf8').catch(() => '') };
}

/**
 * @param {string} cwd
 * @param {string[]} args
 * @param {{ npm?: string, env?: NodeJS.ProcessEnv }} [opts]
 */
function cli(cwd, args, { npm, env = {} } = {}) {
  const { npm_command: _, ...clean } = process.env;
  const PATH = npm ? `${npm}${path.delimiter}${process.env.PATH}` : process.env.PATH;
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 20_000,
    env: { ...clean, PATH, ...env },
  });
}

/**
 * Puts a stand-in for an installed `pipeotter` in a folder; it prints its arguments.
 * @param {string} dir
 */
async function installStandIn(dir) {
  const folder = path.join(dir, 'node_modules', 'pipeotter', 'bin');
  await fs.mkdir(folder, { recursive: true });
  await fs.writeFile(path.join(folder, 'pipeotter.mjs'), "console.log('local', ...process.argv.slice(2));\n");
}

test('create makes a project, installs it and says what to do next', async (t) => {
  const dir = await tempDir(t);
  const npm = await fakeNpm(dir);
  const result = cli(dir, ['create', 'my-project'], { npm: npm.folder });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /my-project is ready\.\nNext:\n {2}cd my-project\n {2}pipeotter doctor\n {2}pipeotter dev\n$/);
  await fs.stat(path.join(dir, 'my-project', 'pipelines', 'reel-script.yaml'));
  assert.equal(await npm.calls(), `${path.join(dir, 'my-project')} install --no-audit --no-fund\n`);
});

test('create --agent makes a single agent', async (t) => {
  const dir = await tempDir(t);
  const npm = await fakeNpm(dir);
  const result = cli(dir, ['create', 'my-agent', '--agent'], { npm: npm.folder });
  assert.equal(result.status, 0, result.stderr);
  await fs.stat(path.join(dir, 'my-agent', 'AGENT.md'));
});

test('create --dir picks the folder to make it in', async (t) => {
  const dir = await tempDir(t);
  const npm = await fakeNpm(dir);
  const result = cli(os.tmpdir(), ['create', 'my-project', '--dir', dir], { npm: npm.folder });
  assert.equal(result.status, 0, result.stderr);
  await fs.stat(path.join(dir, 'my-project', 'package.json'));
  assert.ok(result.stdout.includes(`cd ${path.join(dir, 'my-project')}\n`), result.stdout);
});

test('create started with npx says npx in the next steps', async (t) => {
  const dir = await tempDir(t);
  const npm = await fakeNpm(dir);
  const result = cli(dir, ['create', 'my-project'], { npm: npm.folder, env: { npm_command: 'exec' } });
  assert.match(result.stdout, /\n {2}npx pipeotter doctor\n {2}npx pipeotter dev\n$/);
});

test('when npm install fails, create keeps the folder and says how to go on', async (t) => {
  const dir = await tempDir(t);
  const npm = await fakeNpm(dir, 7);
  const result = cli(dir, ['create', 'my-project'], { npm: npm.folder });
  assert.equal(result.status, 1);
  assert.equal(result.stderr, 'my-project was made, but npm install failed. To try again:\n  cd my-project\n  npm install\n');
  assert.doesNotMatch(result.stdout, /is ready/);
  await fs.stat(path.join(dir, 'my-project', 'package.json'));
});

test('create refuses a bad name and a folder in use, and installs nothing', async (t) => {
  const dir = await tempDir(t);
  const npm = await fakeNpm(dir);
  await fs.mkdir(path.join(dir, 'taken'));
  await fs.writeFile(path.join(dir, 'taken', 'keep.txt'), 'stay');
  for (const [name, message] of [['Bad_Name', 'invalid name: Bad_Name'], ['taken', 'refuses: taken is not empty']]) {
    const result = cli(dir, ['create', name], { npm: npm.folder });
    assert.equal(result.status, 1);
    assert.ok(result.stderr.startsWith(message), result.stderr);
  }
  assert.deepEqual(await fs.readdir(path.join(dir, 'taken')), ['keep.txt']);
  assert.equal(await npm.calls(), '');
});

test('a project runs its own pipeotter, also from a folder inside it or with --dir', async (t) => {
  const dir = await tempDir(t);
  const inside = path.join(dir, 'agents', 'writer');
  await fs.mkdir(inside, { recursive: true });
  await installStandIn(dir);
  assert.equal(cli(dir, ['validate']).stdout, 'local validate\n');
  assert.equal(cli(inside, ['validate']).stdout, 'local validate\n');
  assert.equal(cli(os.tmpdir(), ['validate', '--dir', dir]).stdout, `local validate --dir ${dir}\n`);
  assert.equal(cli(os.tmpdir(), [`--dir=${dir}`, 'validate']).stdout, `local --dir=${dir} validate\n`);
});

test('create never uses the pipeotter of the folder it is in', async (t) => {
  const dir = await tempDir(t);
  await installStandIn(dir);
  const npm = await fakeNpm(dir);
  for (const args of [['create', 'one'], ['--dir', dir, 'create', 'two']]) {
    const result = cli(dir, args, { npm: npm.folder });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /is ready/);
  }
});

test('a project that is not installed yet says so', async (t) => {
  const dir = await tempDir(t);
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { pipeotter: '0.1.0' } }));
  const result = cli(dir, ['dev']);
  assert.equal(result.status, 1);
  assert.equal(result.stderr, `Pipeotter is not installed in ${dir} yet. Run npm install there first.\n`);
});
