import fs from 'node:fs';
import path from 'node:path';
import { Cron } from 'croner';

/** @type {RegExp} */
const BRAIN_SPEC_RE = /^[^/]+\/[^/]+$/;

/**
 * @param {string} spec
 * @returns {boolean}
 */
function isBrainSpec(spec) {
  return typeof spec === 'string' && BRAIN_SPEC_RE.test(spec);
}

/**
 * @param {string} expr
 * @returns {boolean}
 */
export function isValidSchedule(expr) {
  try {
    const job = new Cron(expr, { paused: true });
    job.stop();
    return true;
  } catch {
    return false;
  }
}

/**
 * @param {string} spec
 * @param {string} role
 * @param {string[]} problems
 */
function checkBrain(spec, role, problems) {
  if (!isBrainSpec(spec)) {
    problems.push(`brain "${spec}" for ${role} must look like driver/model`);
  }
}

/**
 * @typedef {import('./index.mjs').Agent} Agent
 */

/**
 * Tools a workflow can call: only its own `meta.tools` (the runner rejects others).
 * @param {{ meta: { tools?: string[] } }} workflow
 * @returns {Set<string>}
 */
export function toolsUsedBy(workflow) {
  return new Set(workflow.meta.tools ?? []);
}

/**
 * Whether the gates would ask for sign-off before running this tool
 * (mirrors the policy/reversibility checks in `core/gates.mjs`, where
 * `defaultPolicy: 'deny'` denies only after the sign-off).
 * @param {Agent} agent
 * @param {string} name
 */
export function asksForSignoff(agent, name) {
  const tool = agent.tools.get(name);
  if (!tool) return false;
  const gates = /** @type {{ policies?: Record<string, string> } | undefined} */ (
    agent.config?.gates
  );
  const policies = gates?.policies ?? {};
  const policy = Object.hasOwn(policies, name) ? policies[name] : undefined;
  if (policy === 'allow' || policy === 'deny') return false;
  return tool.reversible === false || policy === 'signoff';
}

/**
 * Whether a tool's source calls `sh(`. Unreadable sources count as no.
 * @param {Agent} agent
 * @param {string} name
 */
function runsCommands(agent, name) {
  try {
    const file = agent.toolFiles?.get(name);
    if (!file) return false;
    const text = fs.readFileSync(file, 'utf8');
    return /\bsh\s*\(/.test(text);
  } catch {
    return false;
  }
}

/**
 * The warning for a tool that runs without asking, if it runs commands.
 * @param {Agent} agent
 * @param {string} tool
 * @returns {string | null}
 */
export function preapprovedWarning(agent, tool) {
  if (!runsCommands(agent, tool)) return null;
  return `tool "${tool}" is pre-approved and runs commands; make sure it never runs files from the bench`;
}

/**
 * @param {unknown} value
 * @returns {value is string[] | 'all'}
 */
function isPreapproveList(value) {
  if (value === 'all') return true;
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

/**
 * Check config schedules and pre-approval; warn about scheduled workflows that
 * will stall on sign-off and pre-approved tools that run commands.
 * @param {Agent} agent
 * @param {string[]} problems
 * @param {string[]} warnings
 */
function checkSchedules(agent, problems, warnings) {
  const configured = Array.isArray(agent.config?.schedules) ? agent.config.schedules : [];
  /** @type {Array<{ workflow: string, preapprove: string[] | 'all' }>} */
  const scheduled = [];
  for (const [wname, workflow] of agent.workflows) {
    const cron = workflow.meta?.trigger?.schedule;
    if (cron != null && cron !== '') scheduled.push({ workflow: wname, preapprove: [] });
  }

  /** @type {Map<unknown, number>} */
  const nameCounts = new Map();
  for (const entry of configured) {
    nameCounts.set(entry?.name, (nameCounts.get(entry?.name) ?? 0) + 1);
  }
  /** @type {Set<unknown>} */
  const reportedDuplicates = new Set();

  for (const entry of configured) {
    const name = entry?.name;
    const wname = entry?.workflow;
    if ((nameCounts.get(name) ?? 0) > 1 && !reportedDuplicates.has(name)) {
      reportedDuplicates.add(name);
      problems.push(`schedule "${name}": name is used by more than one schedule`);
    }
    const owner = agent.workflows.get(name);
    const ownCron = owner?.meta?.trigger?.schedule;
    if (ownCron != null && ownCron !== '') {
      problems.push(`schedule "${name}": name is used by workflow "${name}"'s own schedule`);
    }
    const workflow = agent.workflows.get(wname);
    if (!workflow) {
      problems.push(`schedule "${name}": unknown workflow "${wname}"`);
      continue;
    }
    const preapprove = entry.preapprove === undefined ? [] : entry.preapprove;
    if (!isPreapproveList(preapprove)) {
      problems.push(`schedule "${name}": preapprove must be a list of tool names or "all"`);
      continue;
    }
    if (Array.isArray(preapprove)) {
      const used = toolsUsedBy(workflow);
      for (const tool of preapprove) {
        if (!used.has(tool)) {
          problems.push(`schedule "${name}": preapprove lists "${tool}" which the workflow does not use`);
        } else if (!asksForSignoff(agent, tool)) {
          problems.push(`schedule "${name}": preapprove lists "${tool}" which never asks`);
        }
      }
    }
    scheduled.push({ workflow: wname, preapprove });
  }

  /** @type {Set<string>} */
  const stalls = new Set();
  /** @type {Set<string>} */
  const preapproved = new Set();
  for (const { workflow: wname, preapprove } of scheduled) {
    const workflow = agent.workflows.get(wname);
    for (const tool of toolsUsedBy(workflow)) {
      if (!asksForSignoff(agent, tool)) continue;
      if (preapprove === 'all' || preapprove.includes(tool)) {
        preapproved.add(tool);
      } else if (agent.tools.get(tool)?.reversible === false) {
        stalls.add(wname);
      }
    }
  }
  for (const wname of stalls) {
    warnings.push(
      `workflow "${wname}" is scheduled without pre-approval; irreversible steps will wait for sign-off`,
    );
  }
  for (const tool of preapproved) {
    const warning = preapprovedWarning(agent, tool);
    if (warning) warnings.push(warning);
  }
}

/**
 * @param {Agent} agent
 * @returns {{ ok: boolean, problems: string[], warnings: string[] }}
 */
export function validateAgent(agent) {
  /** @type {string[]} */
  const problems = [...agent.problems];
  /** @type {string[]} */
  const warnings = [];

  const rawBench = /** @type {Record<string, unknown> | undefined} */ (
    agent.rawConfig?.bench
  );
  if (rawBench && ('keepJobs' in rawBench || 'chatIdleMs' in rawBench)) {
    warnings.push(
      'config: bench.keepJobs and bench.chatIdleMs are no longer used; use bench.keepDays',
    );
  }

  const keepDays = /** @type {{ keepDays?: unknown } | undefined} */ (agent.config?.bench)?.keepDays;
  if (typeof keepDays !== 'number' || !Number.isFinite(keepDays) || keepDays <= 0) {
    problems.push('config: bench.keepDays must be a positive number');
  }

  if (agent.meta.format !== 1) {
    problems.push(
      `AGENT.md format ${agent.meta.format} not supported (expected 1)`,
    );
  }

  for (const role of /** @type {const} */ (['maker', 'checker', 'fast'])) {
    checkBrain(String(agent.meta.brains[role]), role, problems);
  }

  /** @type {Map<string, 'skill' | 'workflow'>} */
  const names = new Map();
  for (const [name] of agent.skills) {
    if (names.has(name)) {
      problems.push(`name "${name}" used by more than one skill/workflow`);
    } else {
      names.set(name, 'skill');
    }
  }
  for (const [name] of agent.workflows) {
    if (names.has(name)) {
      problems.push(`name "${name}" used by more than one skill/workflow`);
    } else {
      names.set(name, 'workflow');
    }
  }

  for (const skill of agent.skills.values()) {
    for (const tool of skill.tools) {
      if (!agent.tools.has(tool)) {
        problems.push(`skill "${skill.name}" uses missing tool "${tool}"`);
      }
    }
    if (skill.brains.maker != null) {
      checkBrain(skill.brains.maker, 'maker', problems);
    }
    if (skill.brains.checker != null) {
      checkBrain(skill.brains.checker, 'checker', problems);
    }
  }

  for (const workflow of agent.workflows.values()) {
    const meta = workflow.meta;
    const wname = meta.name;
    for (const tool of meta.tools ?? []) {
      if (!agent.tools.has(tool)) {
        problems.push(`workflow "${wname}" uses missing tool "${tool}"`);
      }
    }
    for (const skill of meta.skills ?? []) {
      if (!agent.skills.has(skill)) {
        problems.push(`workflow "${wname}" uses missing skill "${skill}"`);
      }
    }
    const schedule = meta.trigger?.schedule;
    if (schedule != null && typeof schedule === 'string') {
      if (!isValidSchedule(schedule)) {
        problems.push(`workflow "${wname}": invalid schedule "${schedule}"`);
      }
    }
  }

  checkSchedules(agent, problems, warnings);

  return { ok: problems.length === 0, problems, warnings };
}