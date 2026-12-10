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
function isValidSchedule(expr) {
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

  return { ok: problems.length === 0, problems, warnings };
}