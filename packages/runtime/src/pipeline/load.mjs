import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Cron } from 'croner';
import { isCollection, parseDocument, visit } from 'yaml';
import { disk, versionOf } from '../loader/disk.mjs';
import { loadAgent, rereadAgent } from '../loader/index.mjs';
import { asksForSignoff, isValidSchedule, preapprovedWarning, toolsUsedBy, validateAgent } from '../loader/validate.mjs';
import { nextTime } from './clock.mjs';
import { STEP_ICONS } from './page/icons.js';
import { findRefs } from './template.mjs';

export const NAME = /^[a-z][a-z0-9-]{0,63}$/;
const INPUT_NAME = /^[A-Za-z0-9_-]+$/;
const PIPELINE_KEYS = ['name', 'description', 'input', 'steps', 'output', 'allow', 'schedule'];
const SCHEDULE_KEYS = ['cron', 'timezone', 'input'];
/** The time zones with three letters. Node also knows others, such as IST, which can mean several places. */
const SHORT_ZONES = ['UTC', 'GMT', 'UCT', 'EST', 'MST', 'HST', 'CET', 'EET', 'MET', 'WET', 'PRC', 'ROC', 'ROK'];
export const LOOK_KEYS = ['stage', 'icon', 'summary'];
export const STEP_KEYS = [
  'id', 'agent', 'ask', 'skill', 'task', 'workflow', 'input', 'check', 'approve', 'files',
  'beside', 'may_ask', 'review', 'back_to', 'tries', ...LOOK_KEYS,
];
export const KINDS = /** @type {const} */ (['ask', 'skill', 'workflow', 'check', 'approve']);
export const MAX_TRIES = 3;
/** How many pipeline runs work at the same time, unless the project says otherwise. */
const MAX_ACTIVE = { default: 3, highest: 20 };

/** @typedef {import('../loader/index.mjs').Agent} Agent */

/**
 * @typedef {Object} Step
 * @property {string} id
 * @property {string} agent Empty for `approve`, which a person does.
 * @property {typeof KINDS[number]} kind
 * @property {string | null} name The skill or workflow.
 * @property {unknown} input Unfilled `ask` or `check` text, `task` text, workflow input, or what to approve.
 * @property {string[]} files
 * @property {boolean} [beside] Runs together with the step before it.
 * @property {boolean} [mayAsk] The agent may ask the person for what is missing.
 * @property {true} [review] A reviewer judges the work before the run goes on.
 * @property {string} [backTo] The step that does its work again when this one does not pass.
 * @property {number} [tries] How often a check may send back by itself.
 * @property {string} [stage] Name of the stage that starts here on the page.
 * @property {string} [icon] One of `STEP_ICONS`.
 * @property {string} [summary] A few words for its card.
 */

/**
 * @typedef {Object} Pipeline
 * @property {string} name
 * @property {string} description
 * @property {Record<string, string>} input
 * @property {Step[]} steps
 * @property {string} output
 * @property {string[]} allow Tools that its runs may use without asking.
 * @property {Array<{ cron: string, timezone?: string, input: Record<string, string> }>} schedule When it starts by itself.
 */

/**
 * @typedef {Object} Project
 * @property {string} dir
 * @property {string} name
 * @property {{ host: string, port: number, maxActive: number }} config
 * @property {Map<string, Agent>} agents
 * @property {Map<string, Pipeline>} pipelines Only those without problems.
 * @property {Map<string, { file: string, version: string }>} sources The file of each
 *   pipeline, from the project folder, and the state in which it was read.
 * @property {Set<string>} resting Those of `pipelines` that are no longer like this in the files,
 *   or that use an agent of which this is true, and could not be taken in. Empty after loading.
 * @property {string[]} problems
 * @property {string[]} warnings
 */

/** @param {unknown} err */
function errorText(err) {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/\s+/g, ' ').trim();
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isMapping(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value */
function isText(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

/**
 * @param {Project} project
 * @param {'agents' | 'pipelines'} folder
 * @param {import('../loader/disk.mjs').Disk} from
 */
async function entries(project, folder, from) {
  try {
    const found = await from.list(path.join(project.dir, folder));
    return found.sort((a, b) => a.name.localeCompare(b.name));
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
      project.problems.push(`${folder}: ${errorText(err)}`);
    } else if (folder === 'pipelines') {
      project.problems.push('pipelines/ is missing. Add a pipeline with: pipeotter new pipeline <name>');
    }
    return [];
  }
}

/** @param {string} target */
async function isFolder(target) {
  try {
    return (await fs.stat(target)).isDirectory();
  } catch {
    return false;
  }
}

/** @param {string} dir */
async function hasAgentMd(dir) {
  try {
    await fs.stat(path.join(dir, 'AGENT.md'));
    return true;
  } catch {
    return false;
  }
}

/**
 * Whether the folder is a project and not a single agent. Without `pipelines/`
 * it is an incomplete one if it has `agents/` and is no agent itself.
 * @param {string} dir
 * @returns {Promise<boolean>}
 */
export async function isProject(dir) {
  if (await isFolder(path.join(dir, 'pipelines'))) return true;
  return (await isFolder(path.join(dir, 'agents'))) && !(await hasAgentMd(dir));
}

/**
 * @param {string} dir
 * @param {string[]} problems
 * @returns {Promise<string>}
 */
async function loadName(dir, problems) {
  try {
    const pkg = JSON.parse(await fs.readFile(path.join(dir, 'package.json'), 'utf8'));
    if (isText(pkg?.name)) return pkg.name;
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') {
      problems.push(`package.json: ${errorText(err)}`);
    }
  }
  return path.basename(dir);
}

/**
 * @param {string} dir
 * @param {string[]} problems
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<Project['config']>}
 */
async function loadProjectConfig(dir, problems, env) {
  const file = path.join(dir, 'pipeotter.config.mjs');
  let config = { host: '127.0.0.1', port: 3000, maxActive: MAX_ACTIVE.default };
  const report = (/** @type {unknown} */ err) => {
    problems.push(`pipeotter.config.mjs: ${errorText(err)}`);
  };
  /** @type {import('node:fs').Stats | undefined} */
  let st;
  try {
    st = await fs.stat(file);
  } catch (err) {
    if (/** @type {NodeJS.ErrnoException} */ (err).code !== 'ENOENT') report(err);
  }
  // Apart from the stat, so that a missing file the config itself reads is not taken for no config.
  if (st) {
    try {
      const mod = await import(`${pathToFileURL(file).href}?v=${st.mtimeMs}`);
      config = { ...config, ...mod.default };
    } catch (err) {
      report(err);
    }
  }
  const { maxActive } = config;
  if (!Number.isInteger(maxActive) || maxActive < 1 || maxActive > MAX_ACTIVE.highest) {
    report(`maxActive must be a whole number from 1 to ${MAX_ACTIVE.highest}`);
    config.maxActive = MAX_ACTIVE.default;
  }
  if (env.PIPEOTTER_HOST) config.host = env.PIPEOTTER_HOST;
  return config;
}

/**
 * Whether the agent would start runs by itself. Nobody would see those in a
 * project: the page shows only pipeline runs, and has nowhere to sign them off.
 * @param {Agent} agent
 */
function hasSchedules(agent) {
  const configured = agent.config.schedules;
  if (Array.isArray(configured) ? configured.length > 0 : configured != null) return true;
  return [...agent.workflows.values()].some((workflow) => workflow.meta?.trigger?.schedule);
}

/**
 * @param {Project} project
 * @param {import('../loader/disk.mjs').Disk} from
 * @param {Map<string, Agent>} [running]
 */
async function loadAgents(project, from, running) {
  for (const entry of await entries(project, 'agents', from)) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const prefix = `agents/${entry.name}: `;
    if (!NAME.test(entry.name)) project.problems.push(`${prefix}name must match ${NAME}`);
    try {
      const known = running?.get(entry.name);
      const agent = known
        ? await rereadAgent(known, from)
        : await loadAgent(path.join(project.dir, 'agents', entry.name), from);
      project.agents.set(entry.name, agent);
      // Without a readable AGENT.md, validation would only repeat that in other words.
      const unread = agent.problems.some((problem) => problem.startsWith('AGENT.md'));
      const result = unread ? { problems: agent.problems, warnings: [] } : validateAgent(agent);
      project.problems.push(...result.problems.map((problem) => prefix + problem));
      project.warnings.push(...result.warnings.map((warning) => prefix + warning));
      if (hasSchedules(agent)) {
        project.problems.push(`${prefix}schedules work only for a single agent, not in a project. Give the pipeline a schedule instead`);
      }
    } catch (err) {
      project.problems.push(prefix + errorText(err));
    }
  }
}

/**
 * @typedef {Object} Known What a reference may point to at one place in a pipeline.
 * @property {Record<string, string> | null} input Null when `input` itself is wrong.
 * @property {Map<string, Step['kind'] | undefined>} earlier The steps that have run by
 *   then: id to kind, undefined when the step's kind is itself wrong.
 * @property {Map<string, Step['kind'] | undefined>} [beside] Those that run together with it.
 */

/**
 * @param {unknown} value
 * @param {Known} known
 * @param {(problem: string) => void} report
 */
function checkRefs(value, known, report) {
  for (const ref of findRefs(value)) {
    const [root, name, field, ...deeper] = ref.split('.');
    if (root === 'input' && name) {
      const declared = known.input;
      if (declared && (ref !== `input.${name}` || !Object.hasOwn(declared, name))) {
        report(`"${ref}" is not in input`);
      }
    } else if (root === 'steps' && name) {
      if (!known.earlier.has(name)) report(`"${ref}" is not an earlier step`);
      else if (field !== 'output') report(`"${ref}" must be steps.${name}.output`);
      else if (deeper.length > 0 && ['ask', 'skill', 'check'].includes(String(known.earlier.get(name)))) {
        report(`"${ref}" reads inside text: step "${name}" is not a workflow`);
      }
    } else {
      report(`"${ref}" must start with input. or steps.`);
    }
  }
}

/**
 * @param {Record<string, unknown>} value
 * @param {string[]} allowed
 * @param {(problem: string) => void} report
 * @returns {boolean} Whether there was an unknown key, which may be a misspelled one.
 */
function checkKeys(value, allowed, report) {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  for (const key of unknown) report(`unknown key "${key}"`);
  return unknown.length > 0;
}

/**
 * @param {Record<string, unknown>} raw
 * @param {boolean} misspelled
 * @param {Project} project
 * @param {(problem: string) => void} report
 * @returns {Pick<Step, 'kind' | 'name' | 'input'> | null}
 */
function readWork(raw, misspelled, project, report) {
  const kinds = KINDS.filter((kind) => Object.hasOwn(raw, kind));
  if (kinds.length !== 1) {
    if (!(misspelled && kinds.length === 0)) report('use exactly one of ask, skill, workflow, check or approve');
    return null;
  }
  const [kind] = kinds;
  if (kind !== 'skill' && Object.hasOwn(raw, 'task')) report('task only goes with skill');
  if (kind !== 'workflow' && Object.hasOwn(raw, 'input')) report('input only goes with workflow');

  if (kind === 'ask' || kind === 'check' || kind === 'approve') {
    if (!isText(raw[kind])) report(`${kind} must be text`);
    return { kind, name: null, input: raw[kind] };
  }

  const name = String(raw[kind]);
  const agent = project.agents.get(String(raw.agent));
  // A skill or workflow that failed to load is already among the agent's problems.
  const failed = agent?.problems.some((problem) => problem.startsWith(`${kind}s/${name}:`));
  if (agent && !failed && !agent[`${kind}s`].has(name)) {
    report(`agent "${raw.agent}" has no ${kind} "${name}"`);
  }

  if (kind === 'skill') {
    if (!Object.hasOwn(raw, 'task')) {
      if (!misspelled) report('skill needs a task');
    } else if (!isText(raw.task)) {
      report('task must be text');
    }
    return { kind, name, input: raw.task };
  }
  const input = raw.input ?? {};
  if (!isMapping(input)) report('input must be a mapping');
  return { kind, name, input };
}

/**
 * How the step looks on the page; a key that is not there is left out.
 * @param {Record<string, unknown>} raw
 * @param {(problem: string) => void} report
 * @returns {Pick<Step, 'stage' | 'icon' | 'summary'>}
 */
function readLook(raw, report) {
  /** @type {Record<string, string>} */
  const look = {};
  for (const key of LOOK_KEYS) {
    if (!Object.hasOwn(raw, key)) continue;
    const value = raw[key];
    if (!isText(value)) report(`${key} must be text`);
    else if (key === 'icon' && !STEP_ICONS.includes(String(value))) {
      report(`unknown icon "${value}". Use one of ${STEP_ICONS.join(', ')}`);
    } else look[key] = String(value);
  }
  return look;
}

/**
 * How the step runs; a key that is not there is left out.
 * @param {Record<string, unknown>} raw
 * @param {Step['kind'] | undefined} kind
 * @param {Known} known
 * @param {Project} project
 * @param {(problem: string) => void} report
 * @returns {Pick<Step, 'beside' | 'mayAsk' | 'review' | 'backTo' | 'tries'>}
 */
function readFlow(raw, kind, known, project, report) {
  /** @type {Pick<Step, 'beside' | 'mayAsk' | 'review' | 'backTo' | 'tries'>} */
  const flow = {};
  for (const key of ['beside', 'may_ask', 'review']) {
    if (Object.hasOwn(raw, key) && typeof raw[key] !== 'boolean') report(`${key} must be true or false`);
  }
  if (raw.beside === true) {
    if (known.earlier.size + (known.beside?.size ?? 0) === 0) report('beside needs a step before it');
    if (Object.hasOwn(raw, 'stage')) report('a step with beside cannot start a stage');
    flow.beside = true;
  }
  if (raw.may_ask === true) {
    if (kind && kind !== 'ask') report('may_ask only goes with ask');
    flow.mayAsk = true;
  }
  if (raw.review === true) {
    if (kind && kind !== 'ask' && kind !== 'skill') report('review only goes with ask or skill');
    const agent = project.agents.get(String(raw.agent));
    const tools = (kind === 'skill' && agent?.skills.get(String(raw.skill))?.tools) || [];
    const final = tools.find((tool) => agent?.tools.get(tool)?.reversible === false);
    if (final) report(`review does not go with a skill that uses "${final}", because doing the work again would use it again`);
    flow.review = true;
  }
  const judges = kind === 'check' || kind === 'approve';
  if (Object.hasOwn(raw, 'back_to')) {
    const target = String(raw.back_to);
    if (kind && !judges) report('back_to only goes with check or approve');
    else if (!known.earlier.has(target)) report(`back_to: "${target}" is not an earlier step`);
    else if (!['ask', 'skill', undefined].includes(known.earlier.get(target))) report(`back_to: step "${target}" must be an ask or a skill`);
    flow.backTo = target;
  }
  if (Object.hasOwn(raw, 'tries')) {
    if (kind && kind !== 'check') report('tries only goes with check');
    else if (!Object.hasOwn(raw, 'back_to')) report('tries needs back_to');
    if (!Number.isInteger(raw.tries) || Number(raw.tries) < 1 || Number(raw.tries) > MAX_TRIES) report(`tries must be 1 to ${MAX_TRIES}`);
    flow.tries = Number(raw.tries);
  }
  return flow;
}

/**
 * @param {unknown} raw
 * @param {number} index
 * @param {Known} known
 * @param {Project} project
 * @param {(problem: string) => void} report
 * @returns {Step | null}
 */
function readStep(raw, index, known, project, report) {
  if (!isMapping(raw)) {
    report(`step ${index + 1} must be a mapping`);
    return null;
  }
  const id = typeof raw.id === 'string' ? raw.id : '';
  const at = (/** @type {string} */ problem) => report(`step ${id || index + 1}: ${problem}`);
  const misspelled = checkKeys(raw, STEP_KEYS, at);

  if (!id) {
    if (!misspelled) report(`step ${index + 1} needs an id`);
  } else if (!NAME.test(id)) {
    report(`step id "${id}" must match ${NAME}`);
  } else if (known.earlier.has(id) || known.beside?.has(id)) {
    report(`step id "${id}" is used twice`);
  }

  const byPerson = Object.hasOwn(raw, 'approve');
  if (byPerson) {
    if (Object.hasOwn(raw, 'agent')) at('approve is done by you, so it has no agent');
  } else if (!isText(raw.agent)) {
    if (!misspelled) at('needs an agent');
  } else if (
    !project.agents.has(String(raw.agent)) &&
    // With `agents/` itself unreadable, no agent can be known.
    !project.problems.some((problem) => problem.startsWith('agents: '))
  ) {
    at(`unknown agent "${raw.agent}"`);
  }

  const work = readWork(raw, misspelled, project, at);
  for (const value of [raw.ask, raw.task, raw.input, raw.check, raw.approve]) checkRefs(value, known, at);

  const files = raw.files ?? [];
  if (!Array.isArray(files)) {
    at('files must be a list of step ids');
  } else {
    for (const file of files) {
      if (!known.earlier.has(file)) at(`files: "${file}" is not an earlier step`);
    }
  }

  const flow = readFlow(raw, work?.kind, known, project, at);
  if (byPerson && Object.hasOwn(raw, 'files')) at('approve has no files');
  return work && { id, agent: byPerson ? '' : String(raw.agent), ...work, files: /** @type {string[]} */ (files), ...flow, ...readLook(raw, at) };
}

/**
 * @param {unknown} raw
 * @param {(problem: string) => void} report
 * @returns {Record<string, string> | null}
 */
function readInput(raw, report) {
  if (!isMapping(raw)) {
    report('input must be a mapping of names to descriptions');
    return null;
  }
  for (const [name, description] of Object.entries(raw)) {
    if (!INPUT_NAME.test(name)) report(`input name "${name}" may only use letters, digits, - and _`);
    if (typeof description !== 'string') report(`input "${name}" needs a description`);
  }
  return /** @type {Record<string, string>} */ (raw);
}

/**
 * @param {Step} step
 * @param {Project} project
 * @returns {{ agent: Agent, tools: Iterable<string> } | null} Null when its skill or workflow is not known.
 */
function toolsOf(step, project) {
  const agent = project.agents.get(step.agent);
  const skill = step.kind === 'skill' && agent?.skills.get(String(step.name));
  if (agent && skill) return { agent, tools: skill.tools };
  const workflow = step.kind === 'workflow' && agent?.workflows.get(String(step.name));
  if (agent && workflow) return { agent, tools: toolsUsedBy(workflow) };
  return null;
}

/**
 * The tools that a step uses without asking only because `allow` names them.
 * @param {Step} step
 * @param {string[]} allow
 * @param {Project} project
 * @returns {string[]}
 */
export function preapprovedIn(step, allow, project) {
  const { agent, tools } = toolsOf(step, project) ?? { tools: [] };
  return [...tools].filter((tool) => agent && allow.includes(tool) && asksForSignoff(agent, tool));
}

/**
 * The tools that runs may use without asking. Each has to be one that a step
 * can use and that would ask, so that a wrong name does not go unseen.
 * @param {unknown} raw
 * @param {Step[]} steps
 * @param {boolean} complete Whether `steps` has all steps of the file.
 * @param {Project} project
 * @param {(problem: string) => void} report
 * @param {(warning: string) => void} warn
 * @returns {string[]}
 */
function readAllow(raw, steps, complete, project, report, warn) {
  if (!Array.isArray(raw) || !raw.every(isText)) {
    report('allow must be a list of tool names');
    return [];
  }
  const working = steps.filter((step) => step.kind === 'skill' || step.kind === 'workflow');
  const known = working.flatMap((step) => toolsOf(step, project) ?? []);
  for (const name of raw) {
    const users = known.filter(({ tools }) => [...tools].includes(name)).map(({ agent }) => agent);
    if (users.length === 0) {
      // A step that is wrong itself is already a problem, and might have used it.
      if (complete && known.length === working.length) report(`allow: no step can use the tool "${name}"`);
      continue;
    }
    const asking = users.filter((agent) => asksForSignoff(agent, name));
    // A tool that is missing is already among the agent's problems.
    if (asking.length === 0 && users.every((agent) => agent.tools.has(name))) report(`allow: the tool "${name}" never asks`);
    for (const agent of asking) {
      const warning = preapprovedWarning(agent, name);
      if (warning) warn(warning);
    }
  }
  return raw;
}

/**
 * What is wrong with the input for a run.
 * @param {Record<string, string>} declared
 * @param {Record<string, unknown>} input
 * @returns {string[]}
 */
export function inputProblems(declared, input) {
  return [
    ...Object.keys(declared)
      .filter((name) => !Object.hasOwn(input, name) || !isText(input[name]))
      .map((name) => `input "${name}" must be text`),
    ...Object.keys(input)
      .filter((name) => !Object.hasOwn(declared, name))
      .map((name) => `unknown input "${name}"`),
  ];
}

/** @param {unknown} zone */
function isTimeZone(zone) {
  // Node also takes differences such as +05:30, which are no time zones.
  if (typeof zone !== 'string' || !/^[a-z]/i.test(zone)) return false;
  if (zone.length === 3 && !SHORT_ZONES.includes(zone.toUpperCase())) return false;
  try {
    new Intl.DateTimeFormat('en', { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {unknown} cron
 * @param {(problem: string) => void} report
 */
function checkCron(cron, report) {
  if (typeof cron !== 'string' || !isText(cron)) report('needs a cron time, such as "0 9 * * 1-5"');
  else if (cron.trim().split(/\s+/).length !== 5) report(`cron "${cron}" must have five parts: minute, hour, day, month and weekday`);
  // To croner a question mark is the time at which it reads it.
  else if (cron.includes('?') || !isValidSchedule(cron)) report(`cron "${cron}" is not a valid time`);
  else if (nextTime(new Cron(cron, { paused: true }), Date.now()) === null) report(`cron "${cron}" never comes`);
}

/**
 * The times at which a pipeline starts by itself, each with the input of its run.
 * @param {unknown} raw
 * @param {Record<string, string> | null} declared Null when the pipeline's `input` itself is wrong.
 * @param {(problem: string) => void} report
 * @param {(warning: string) => void} warn
 * @returns {Pipeline['schedule']}
 */
function readSchedule(raw, declared, report, warn) {
  if (!Array.isArray(raw)) {
    report('schedule must be a list of times');
    return [];
  }
  /** @type {Map<string, number>} */
  const known = new Map();
  return raw.map((entry, index) => {
    if (!isMapping(entry)) {
      report(`schedule ${index + 1} must be a mapping`);
      return { cron: '', input: {} };
    }
    const at = (/** @type {string} */ problem) => report(`schedule ${index + 1}: ${problem}`);
    const misspelled = checkKeys(entry, SCHEDULE_KEYS, at);
    const { cron, timezone, input = {} } = entry;
    if (!misspelled || Object.hasOwn(entry, 'cron')) checkCron(cron, at);
    if (timezone !== undefined && !isTimeZone(timezone)) {
      at(`timezone "${timezone}" is not a known time zone. Use a name such as Asia/Kolkata`);
    }
    const times = JSON.stringify([String(cron).trim().split(/\s+/), timezone]);
    const same = known.get(times);
    if (same === undefined) known.set(times, index + 1);
    else if (isText(cron)) warn(`schedule ${index + 1} has the same times as schedule ${same}, so only one of them starts a run`);
    if (!isMapping(input)) at('input must be a mapping');
    else if (declared && (!misspelled || Object.hasOwn(entry, 'input'))) inputProblems(declared, input).forEach(at);
    return /** @type {Pipeline['schedule'][number]} */ ({ cron, ...(timezone !== undefined && { timezone }), input });
  });
}

/**
 * Say where the runs of a schedule will wait, as nobody may be there then.
 * @param {Step[]} steps
 * @param {string[]} allow
 * @param {Project} project
 * @param {(warning: string) => void} warn
 */
function warnOfWaits(steps, allow, project, warn) {
  for (const step of steps) {
    const at = (/** @type {string} */ why) => warn(`step ${step.id}: a scheduled run waits here ${why}`);
    if (step.kind === 'approve') at('for your approval');
    if (step.mayAsk) at('when the agent asks you something');
    const { agent, tools } = toolsOf(step, project) ?? { tools: [] };
    for (const tool of tools) {
      if (agent && !allow.includes(tool) && asksForSignoff(agent, tool)) at(`for your sign-off of the tool "${tool}"`);
    }
  }
}

/**
 * @param {unknown} doc Parsed pipeline file.
 * @param {string} name File name without its extension.
 * @param {Project} project
 * @param {(problem: string) => void} report
 * @param {(warning: string) => void} warn
 * @returns {Pipeline | null}
 */
function readPipeline(doc, name, project, report, warn) {
  if (!isMapping(doc)) {
    report('a pipeline must be a mapping');
    return null;
  }
  const misspelled = checkKeys(doc, PIPELINE_KEYS, report);
  /** @param {string} key Whether a missing key is worth its own problem. */
  const expected = (key) => !misspelled || Object.hasOwn(doc, key);

  if (!NAME.test(name)) report(`name must match ${NAME}`);
  else if (expected('name') && doc.name !== name) report(`name must be "${name}"`);

  const description = doc.description ?? '';
  if (typeof description !== 'string') report('description must be text');

  const input = expected('input') ? readInput(doc.input ?? {}, report) : null;

  const list = Array.isArray(doc.steps) ? doc.steps : [];
  if (list.length === 0 && expected('steps')) report('needs at least one step');

  /** @type {Known} */
  const known = { input, earlier: new Map(), beside: new Map() };
  /** Steps that run together are done only for the steps after them. */
  const join = () => {
    for (const [id, kind] of known.beside) known.earlier.set(id, kind);
    known.beside.clear();
  };
  /** @type {Step[]} */
  const steps = [];
  for (const [index, raw] of list.entries()) {
    if (!isMapping(raw) || raw.beside !== true) join();
    const step = readStep(raw, index, known, project, report);
    if (step) steps.push(step);
    if (isMapping(raw) && typeof raw.id === 'string') known.beside.set(raw.id, step?.kind);
  }
  join();

  const output = doc.output ?? `{{steps.${steps.at(-1)?.id}.output}}`;
  if (typeof output !== 'string') report('output must be text');
  else if (doc.output != null && list.length > 0) checkRefs(output, known, report);

  const complete = list.length > 0 && steps.length === list.length;
  const allow = readAllow(doc.allow ?? [], steps, complete, project, report, warn);

  const schedule = readSchedule(doc.schedule ?? [], input, report, warn);
  if (schedule.length > 0) warnOfWaits(steps, allow, project, warn);

  return /** @type {Pipeline} */ ({ name, description, input, steps, output, allow, schedule });
}

/**
 * @param {string} text
 * @param {(problem: string) => void} report
 * @returns {{ value: unknown } | null}
 */
function parseYaml(text, report) {
  const doc = parseDocument(text, { logLevel: 'error' });
  if (doc.errors.length > 0) throw doc.errors[0];
  let unquoted = false;
  visit(doc, {
    Pair(_, pair) {
      // Unquoted, `{{x}}` is YAML for a mapping whose key is another mapping.
      if (isCollection(pair.key)) unquoted = true;
    },
  });
  if (!unquoted) return { value: doc.toJS() };
  report('put {{...}} in quotes');
  return null;
}

/**
 * @param {Project} project
 * @param {import('../loader/disk.mjs').Disk} from
 */
async function loadPipelines(project, from) {
  /** @type {Set<string>} */
  const seen = new Set();
  for (const entry of await entries(project, 'pipelines', from)) {
    const match = /^(.+)\.ya?ml$/.exec(entry.name);
    if (!match || entry.isDirectory() || entry.name.startsWith('.')) continue;
    const [, name] = match;
    /** @type {Set<string>} */
    const found = new Set();
    const report = (/** @type {string} */ problem) => {
      found.add(`pipelines/${entry.name}: ${problem}`);
    };
    /** @type {Set<string>} */
    const warnings = new Set();
    const warn = (/** @type {string} */ warning) => {
      warnings.add(`pipelines/${entry.name}: ${warning}`);
    };

    if (seen.has(name)) report(`pipeline "${name}" already has a file`);
    seen.add(name);

    /** @type {Pipeline | null} */
    let pipeline = null;
    try {
      const text = await from.read(path.join(project.dir, 'pipelines', entry.name));
      project.sources.set(name, { file: `pipelines/${entry.name}`, version: versionOf(text) });
      const parsed = parseYaml(text, report);
      if (parsed) pipeline = readPipeline(parsed.value, name, project, report, warn);
    } catch (err) {
      const [first] = String(/** @type {Error} */ (err).message).split('\n');
      report(first.replace(/:$/, ''));
    }

    project.problems.push(...found);
    project.warnings.push(...warnings);
    if (pipeline && found.size === 0) project.pipelines.set(name, pipeline);
  }
}

/**
 * Load a project folder. Content problems are collected on `problems` and do not throw.
 * @param {string} dir
 * @param {{ env?: NodeJS.ProcessEnv, from?: import('../loader/disk.mjs').Disk, running?: Map<string, Agent> }} [options]
 *   `running` agents keep their code: only their text is read again.
 * @returns {Promise<Project>}
 */
export async function loadProject(dir, { env = process.env, from = disk, running } = {}) {
  const resolved = path.resolve(dir);
  /** @type {string[]} */
  const problems = [];
  /** @type {Project} */
  const project = {
    dir: resolved,
    name: await loadName(resolved, problems),
    config: await loadProjectConfig(resolved, problems, env),
    agents: new Map(),
    pipelines: new Map(),
    sources: new Map(),
    resting: new Set(),
    problems,
    warnings: [],
  };
  if ((await hasAgentMd(resolved)) && (await isFolder(path.join(resolved, 'pipelines')))) {
    problems.push(
      'AGENT.md and pipelines/ are in the same folder, which can only be one or the other: '
        + 'a single agent (remove pipelines/) or a project (move the agent into agents/<name>/)',
    );
  }
  await loadAgents(project, from, running);
  await loadPipelines(project, from);
  return project;
}
