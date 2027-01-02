#!/usr/bin/env node
// Use Pipeotter on this machine without publishing anything to npm.
//
//   node scripts/local-agent.mjs pack
//       Pack every Pipeotter package into .local-packs/ (exactly what npm would get).
//   node scripts/local-agent.mjs create <name> [--agent] [--dir <parent>]
//       Pack, scaffold a new project (with --agent, a single agent) in
//       <parent>/<name> (default: current folder), point its Pipeotter
//       dependencies at the packed files, npm install, validate.
//   node scripts/local-agent.mjs update [--dir <folder>]
//       Re-pack and reinstall Pipeotter into an existing local project or agent
//       (default: cwd).
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeProblem } from '../packages/create-agent/src/node-version.mjs';
import { isOwnPackage } from './set-version.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packDir = path.join(root, '.local-packs');
const workspaces = ['runtime', 'testing', 'brain-claude-code', 'cli', 'create-agent'];
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';

function run(cmd, args, cwd) {
  execFileSync(cmd, args, { cwd, stdio: 'inherit' });
}

/** Pack every workspace; returns { packageName: absoluteTarballPath }. */
export function pack() {
  fs.rmSync(packDir, { recursive: true, force: true });
  fs.mkdirSync(packDir, { recursive: true });
  const out = {};
  for (const ws of workspaces) {
    const json = execFileSync(npm, ['pack', '--json', '--pack-destination', packDir, '-w', `packages/${ws}`], {
      cwd: root,
      encoding: 'utf8',
    });
    const [info] = JSON.parse(json);
    out[info.name] = path.join(packDir, info.filename);
  }
  console.log(`Packed ${Object.keys(out).length} packages into ${packDir}`);
  return out;
}

/** Rewrite Pipeotter deps in an agent's package.json to file: tarballs. */
export function pointAtPacks(agentDir, tarballs) {
  const file = path.join(agentDir, 'package.json');
  const pkg = JSON.parse(fs.readFileSync(file, 'utf8'));
  for (const field of ['dependencies', 'devDependencies']) {
    for (const name of Object.keys(pkg[field] ?? {})) {
      if (!isOwnPackage(name)) continue;
      if (!tarballs[name]) throw new Error(`no packed tarball for ${name}`);
      pkg[field][name] = `file:${tarballs[name]}`;
    }
  }
  // No dependency of the project itself, but of `pipeotter`.
  pkg.overrides = { ...pkg.overrides, 'create-pipeotter': `file:${tarballs['create-pipeotter']}` };
  fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n');
}

function install(agentDir) {
  // Tarball contents change between packs; drop the lock so npm re-reads them.
  fs.rmSync(path.join(agentDir, 'package-lock.json'), { force: true });
  for (const own of ['@pipeotter', 'pipeotter', 'create-pipeotter']) {
    fs.rmSync(path.join(agentDir, 'node_modules', own), { recursive: true, force: true });
  }
  run(npm, ['install', '--no-audit', '--no-fund'], agentDir);
  run(process.execPath, [path.join(agentDir, 'node_modules', 'pipeotter', 'bin', 'pipeotter.mjs'), 'validate', '--dir', agentDir], agentDir);
}

function flag(args, name) {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
}

function main(argv) {
  const problem = nodeProblem();
  if (problem) throw new Error(problem);
  const args = argv.slice();
  const cmd = args.shift();
  if (cmd === 'pack') {
    pack();
  } else if (cmd === 'create') {
    const parent = path.resolve(flag(args, '--dir') ?? process.cwd());
    const [name, ...rest] = args.filter((arg) => arg !== '--agent');
    if (!name || name.startsWith('-') || rest.length > 0) {
      throw new Error('usage: local-agent.mjs create <name> [--agent] [--dir <parent>]');
    }
    const kind = args.includes('--agent') ? ['--agent'] : [];
    const agentDir = path.join(parent, name);
    if (fs.existsSync(agentDir)) throw new Error(`${agentDir} already exists`);
    const tarballs = pack();
    fs.mkdirSync(parent, { recursive: true });
    // Its output is left out: the next steps it prints are done here.
    execFileSync(process.execPath, [path.join(root, 'packages', 'create-agent', 'bin', 'create.mjs'), name, ...kind], {
      cwd: parent,
      stdio: ['ignore', 'ignore', 'inherit'],
    });
    pointAtPacks(agentDir, tarballs);
    install(agentDir);
    console.log(`\nReady (using local Pipeotter): ${agentDir}\n  cd ${agentDir}\n  npx pipeotter doctor\n  npx pipeotter dev`);
  } else if (cmd === 'update') {
    const agentDir = path.resolve(flag(args, '--dir') ?? process.cwd());
    if (!fs.existsSync(path.join(agentDir, 'package.json'))) throw new Error(`${agentDir} has no package.json`);
    pointAtPacks(agentDir, pack());
    install(agentDir);
    console.log(`\nUpdated ${agentDir} to the current local Pipeotter.`);
  } else {
    throw new Error('usage: local-agent.mjs pack | create <name> [--agent] [--dir <parent>] | update [--dir <folder>]');
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    console.error(err.message);
    process.exit(1);
  }
}
