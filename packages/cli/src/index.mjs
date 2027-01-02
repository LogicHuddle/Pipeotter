import fs from 'node:fs/promises';
import path from 'node:path';
import { Command } from 'commander';
import { createCommand } from './commands/create.mjs';
import { devCommand } from './commands/dev.mjs';
import { doctorCommand } from './commands/doctor.mjs';
import { newCommand } from './commands/new.mjs';
import { runCommand } from './commands/run.mjs';
import { runsCommand } from './commands/runs.mjs';
import { convertChoice, skillInstallCommand } from './commands/skill.mjs';
import { startCommand } from './commands/start.mjs';
import { trialCommand } from './commands/trial.mjs';
import { validateCommand } from './commands/validate.mjs';

/**
 * @param {import('commander').Command} command
 * @returns {string}
 */
function resolveDir(command) {
  /** @type {import('commander').Command | null | undefined} */
  let current = command;
  while (current) {
    const dir = current.opts?.().dir;
    if (typeof dir === 'string' && dir.length > 0) return path.resolve(dir);
    current = current.parent ?? null;
  }
  return path.resolve(process.cwd());
}

/**
 * @param {import('commander').Command} command
 */
function addDir(command) {
  return command.option('--dir <path>', 'agent or project directory');
}

/**
 * @param {unknown} err
 * @returns {never}
 */
function usageExit(err) {
  const code = err && typeof err === 'object' && 'exitCode' in err
    ? /** @type {{ exitCode?: number }} */ (err).exitCode
    : 1;
  process.exit(code === 0 ? 0 : 2);
}

/**
 * @returns {Command}
 */
export function buildProgram() {
  const program = new Command();
  program
    .name('pipeotter')
    .description('Run and manage a Pipeotter agent or pipeline project')
    .option('--dir <path>', 'agent or project directory', process.cwd())
    .exitOverride(usageExit)
    .showHelpAfterError();

  program.command('create')
    .description('Make a new project and install it')
    .argument('<name>', 'name of the project and its folder')
    .option('--agent', 'make a single agent instead of a project')
    .option('--dir <path>', 'folder to make it in (default: the current one)')
    .action(async function action(name, options) {
      process.exitCode = await createCommand({
        parent: resolveDir(this),
        name,
        agent: options.agent === true,
      });
    });

  addDir(program.command('start').description('Run the agent or project'))
    .action(async function action() {
      const code = await startCommand(resolveDir(this));
      if (typeof code === 'number') process.exitCode = code;
    });

  addDir(program.command('dev').description('Run the agent or project and reload on file changes'))
    .action(async function action() {
      process.exitCode = await devCommand(resolveDir(this));
    });

  addDir(
    program
      .command('runs [id]')
      .description('List runs, or show one (reads the database read-only)')
      .option('--jobs', 'hide chat runs')
      .option('--limit <n>', 'how many runs to list', '50'),
  ).action(async function action(id, opts) {
    const limit = Number.parseInt(opts.limit, 10);
    process.exitCode = await runsCommand({
      dir: resolveDir(this),
      id,
      jobs: Boolean(opts.jobs),
      limit: Number.isFinite(limit) && limit > 0 ? limit : 50,
    });
  });

  addDir(program.command('validate').description('Validate the agent or project folder'))
    .action(async function action() {
      process.exitCode = await validateCommand(resolveDir(this));
    });

  addDir(program.command('doctor').description('Check Node, the brain CLI, and login'))
    .action(async function action() {
      process.exitCode = await doctorCommand(resolveDir(this));
    });

  addDir(
    program.command('new')
      .description('Scaffold a tool, skill, workflow, or agent, or create a pipeline with Claude')
      .argument('<kind>', 'tool, skill, or workflow; in a project, agent or pipeline')
      .argument('[name]', 'name matching /^[a-z][a-z0-9-]{0,63}$/; a pipeline can do without one')
      .option('--blank', 'write an example pipeline file instead of starting Claude'),
  ).action(async function action(kind, name, options) {
    if (name === undefined && kind !== 'pipeline') {
      this.error("error: missing required argument 'name'", { code: 'commander.missingArgument' });
    }
    process.exitCode = await newCommand({
      dir: resolveDir(this),
      kind,
      name,
      blank: options.blank === true,
    });
  });

  const skill = program.command('skill').description('Install and manage skills');
  addDir(
    skill.command('install')
      .description('Copy a skill into this agent')
      .argument('<source>', 'local directory or git URL')
      .option('--convert', 'scaffold each script as a tool for review')
      .option('--no-convert', 'leave scripts unconverted'),
  ).action(async function action(source) {
    const choice = convertChoice(process.argv);
    if (choice === 'both') {
      console.error('pass only one of --convert or --no-convert');
      process.exit(2);
    }
    process.exitCode = await skillInstallCommand({
      dir: resolveDir(this),
      source,
      convert: choice,
    });
  });

  addDir(
    program.command('run')
      .description('Run one workflow, or one pipeline of a project')
      .argument('<name>', 'workflow or pipeline name')
      .option('--input <file.json>', 'JSON object passed as input')
      .option('--yes', 'sign off irreversible tools'),
  ).action(async function action(workflow, options) {
    /** @type {Record<string, unknown>} */
    let input = {};
    if (options.input) {
      const text = await fs.readFile(path.resolve(String(options.input)), 'utf8');
      const parsed = JSON.parse(text);
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error('--input must be a JSON object');
      }
      input = /** @type {Record<string, unknown>} */ (parsed);
    }
    process.exitCode = await runCommand({
      dir: resolveDir(this),
      workflow,
      input,
      yes: options.yes === true,
    });
  });

  addDir(program.command('trial').description('Run the agent trials'))
    .action(async function action() {
      process.exitCode = await trialCommand({ dir: resolveDir(this) });
    });

  return program;
}

/**
 * @param {string[]} [argv]
 */
export async function main(argv = process.argv) {
  const program = buildProgram();
  try {
    await program.parseAsync(argv);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && String(err.code).startsWith('commander.')) {
      usageExit(err);
    }
    console.error(err instanceof Error ? err.message : String(err));
    process.exitCode = 1;
  }
}
