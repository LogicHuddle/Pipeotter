import fs from 'node:fs/promises';
import path from 'node:path';
import { BrainError, JournalDivergence, ProtocolError, ToolFailed } from '../errors.mjs';
import { askJournaled } from '../core/cycle.mjs';
import {
  buildCheckerSystem,
  buildPrompt,
  buildSystem,
  buildSystemForBuild,
  checkDecisionPrompt,
  decidePrompt,
} from '../core/prompts/index.mjs';
import { Verdict } from '../core/schemas.mjs';

const CYCLE_DEFAULTS = {
  maxPlanRejects: 2,
  maxStepRejects: 2,
  maxReplans: 3,
  checkPolicy: 'irreversible',
};

/**
 * `askJournaled` throws this unexported error when a brain call crosses a cap.
 * @param {unknown} err
 * @returns {err is Error & { code: string }}
 */
function isCapsPaused(err) {
  if (!(err instanceof Error) || err.name !== 'CapsPaused') return false;
  const code = /** @type {{ code?: unknown }} */ (err).code;
  return typeof code === 'string' && code.startsWith('caps:');
}

/**
 * First three zod issues, as `path: message` joined by `; `.
 * @param {unknown} error
 * @returns {string}
 */
function formatIssues(error) {
  const issues = /** @type {{ issues?: Array<{ path?: Array<string | number>, message?: string }> } | null} */ (
    error
  )?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues
      .slice(0, 3)
      .map((issue) => {
        const segments = (issue.path ?? []).map((segment) => String(segment)).join('.');
        const message = issue.message ?? 'invalid';
        return segments ? `${segments}: ${message}` : message;
      })
      .join('; ');
  }
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? 'invalid');
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function asText(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  const text = JSON.stringify(value, null, 2);
  return text ?? '';
}

/**
 * @param {{ ok?: boolean, value?: unknown, message?: string }} result
 * @returns {string}
 */
function previewOf(result) {
  if (result?.ok === true) return asText(result.value);
  return typeof result?.message === 'string' ? result.message : '';
}

/**
 * @param {string} root
 * @returns {Promise<Map<string, number>>}
 */
async function snapshotFiles(root) {
  /** @type {Map<string, number>} */
  const times = new Map();

  /**
   * @param {string} dir
   * @param {string} rel
   */
  async function walk(dir, rel) {
    /** @type {import('node:fs').Dirent[]} */
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch (err) {
      if (/** @type {NodeJS.ErrnoException} */ (err).code === 'ENOENT') return;
      throw err;
    }
    for (const ent of entries) {
      const relPath = rel ? `${rel}/${ent.name}` : ent.name;
      if (relPath === 'results' || relPath.startsWith('results/')) continue;
      const abs = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        await walk(abs, relPath);
      } else if (ent.isFile()) {
        const st = await fs.stat(abs);
        times.set(relPath, st.mtimeMs);
      }
    }
  }

  await walk(root, '');
  return times;
}

/**
 * Files created or rewritten since `before`, relative to the bench, `results/` excluded.
 * @param {string} root
 * @param {Map<string, number>} before
 * @returns {Promise<string[]>}
 */
async function diffFiles(root, before) {
  const after = await snapshotFiles(root);
  /** @type {string[]} */
  const files = [];
  for (const [rel, mtime] of after) {
    if (!before.has(rel) || before.get(rel) !== mtime) files.push(rel);
  }
  files.sort();
  return files;
}

/**
 * Run one workflow. Replays journaled tool, decide, and build calls.
 * Never throws: tool failures, journal divergence, protocol errors, and caps
 * pauses are returned as a status.
 *
 * @param {object} opts
 * @returns {Promise<{ status: 'done' | 'failed' | 'paused', output?: unknown, error?: { code: string, message: string } }>}
 */
export async function runWorkflow(opts) {
  const emit = typeof opts.emit === 'function' ? opts.emit : () => {};
  const workflow = opts.workflow;
  const agent = opts.agent ?? {};
  const journal = opts.journal;
  const benchDir = opts.benchDir;
  const signal = opts.signal;

  /**
   * @param {'failed' | 'paused'} status
   * @param {string} code
   * @param {string} message
   */
  function finish(status, code, message) {
    try {
      emit({ type: 'error', code, message });
    } catch {
      // A failing emit must not escape the workflow.
    }
    return { status, error: { code, message } };
  }

  /**
   * @param {unknown} err
   */
  function failure(err) {
    if (isCapsPaused(err)) {
      return finish('paused', err.code, err.message);
    }
    if (err instanceof ToolFailed) {
      return finish('failed', 'tool_failed', err.message);
    }
    if (err instanceof ProtocolError) {
      return finish('failed', 'protocol', err.message);
    }
    if (err instanceof JournalDivergence) {
      return finish('failed', 'journal_divergence', err.message);
    }
    if (err instanceof BrainError) {
      return finish('failed', err.code, err.message);
    }
    const message = err instanceof Error ? err.message : String(err);
    return finish('failed', 'internal', message);
  }

  const schema = workflow?.meta?.inputSchema;
  if (schema == null || typeof schema.safeParse !== 'function') {
    return finish('failed', 'invalid_input', 'workflow input schema is missing');
  }
  const parsed = schema.safeParse(opts.input);
  if (!parsed.success) {
    return finish('failed', 'invalid_input', formatIssues(parsed.error));
  }

  const cycle = { ...CYCLE_DEFAULTS, ...(opts.config?.cycle ?? {}) };
  const identity = typeof agent.identity === 'string' ? agent.identity : '';
  let callCount = 0;

  const state = {
    brains: opts.brains,
    caps: opts.caps,
    journal,
    benchDir,
    signal,
    emit,
    session: opts.session ?? null,
    /**
     * @param {string | null} id
     */
    setSession(id) {
      state.session = id;
      if (typeof opts.setSession === 'function') opts.setSession(id);
    },
    /**
     * @param {object} snapshot
     */
    saveCaps(snapshot) {
      if (typeof opts.saveCaps === 'function') opts.saveCaps(snapshot);
    },
  };

  function nextCall() {
    callCount += 1;
    return callCount;
  }

  /**
   * @param {unknown} override
   * @returns {string}
   */
  function makerSpec(override) {
    if (typeof override === 'string' && override.length > 0) return override;
    const fromWorkflow = workflow?.meta?.brains?.maker;
    if (typeof fromWorkflow === 'string' && fromWorkflow.length > 0) return fromWorkflow;
    const fromAgent = agent.meta?.brains?.maker;
    if (typeof fromAgent === 'string' && fromAgent.length > 0) return fromAgent;
    return 'claude-code/sonnet';
  }

  /**
   * @returns {string}
   */
  function checkerSpec() {
    const fromWorkflow = workflow?.meta?.brains?.checker;
    if (typeof fromWorkflow === 'string' && fromWorkflow.length > 0) return fromWorkflow;
    const fromAgent = agent.meta?.brains?.checker;
    if (typeof fromAgent === 'string' && fromAgent.length > 0) return fromAgent;
    return 'claude-code/opus';
  }

  /**
   * @param {unknown} name
   */
  function resolveSkill(name) {
    if (typeof name !== 'string' || name.length === 0) return null;
    const skill = agent.skills?.get?.(name);
    if (skill == null || typeof skill !== 'object') return null;
    return /** @type {{ name?: string, body?: string, dir?: string }} */ (skill);
  }

  /**
   * @param {*} result
   */
  function finishTool(result) {
    if (result?.ok === true) return result.value;
    throw new ToolFailed(result);
  }

  /**
   * @param {string} name
   * @param {*} result
   */
  function toolResultEvent(name, result) {
    /** @type {{ type: string, tool: string, ok: boolean, preview: string, denied?: { reason: string } }} */
    const event = {
      type: 'tool_result',
      tool: name,
      ok: result?.ok === true,
      preview: previewOf(result).slice(0, 500),
    };
    if (result?.ok !== true && result?.error === 'gate_denied' && typeof result?.reason === 'string') {
      event.denied = { reason: result.reason };
    }
    return event;
  }

  /**
   * @param {string} name
   * @param {unknown} args
   */
  async function tool(name, args) {
    const allowed = Array.isArray(workflow?.meta?.tools) ? workflow.meta.tools : [];
    if (!allowed.includes(name)) {
      throw new ToolFailed({
        ok: false,
        error: 'gate_denied',
        reason: 'policy_denied',
        message: 'tool not listed in workflow meta.tools',
      });
    }
    const toolDef = agent.tools?.get?.(name);
    if (!toolDef) {
      throw new ToolFailed({
        ok: false,
        error: 'gate_denied',
        reason: 'policy_denied',
        message: `unknown tool "${name}"`,
      });
    }

    const key = `w${nextCall()}:${name}`;
    const replayed = journal.replay('tool', key);
    if (replayed.hit) return finishTool(replayed.value);

    emit({
      type: 'tool_call',
      tool: name,
      args,
      reversible: toolDef.reversible === true,
    });
    const result = await opts.gates.execute(toolDef, {
      args,
      benchDir,
      signal,
    });
    journal.record('tool', key, result);
    emit(toolResultEvent(name, result));
    return finishTool(result);
  }

  /**
   * @param {string} key
   * @param {string} question
   * @param {unknown} value
   */
  function commitDecide(key, question, value) {
    const recorded = journal.replay('decide', key);
    const finalValue = recorded.hit ? recorded.value : value;
    if (!recorded.hit) journal.record('decide', key, finalValue);
    emit({ type: 'decide', question, proposal: finalValue, final: true });
    return finalValue;
  }

  /**
   * @param {string} key
   * @param {string} question
   * @param {unknown} proposal
   * @param {string} feedback
   * @param {{ safeParse: (value: unknown) => { success: true, data: unknown } | { success: false, error: unknown } }} returns
   */
  async function askHuman(key, question, proposal, feedback, returns) {
    const recorded = journal.replay('decide', key);
    if (recorded.hit) {
      emit({ type: 'decide', question, proposal: recorded.value, final: true });
      return recorded.value;
    }
    let hint = feedback;
    while (true) {
      const answer = await opts.waitFor({
        kind: 'input',
        question,
        payload: { proposal, feedback: hint },
      });
      const parsedAnswer = returns.safeParse(answer);
      if (parsedAnswer.success) {
        journal.record('decide', key, parsedAnswer.data);
        emit({ type: 'decide', question, proposal: parsedAnswer.data, final: true });
        return parsedAnswer.data;
      }
      hint = formatIssues(parsedAnswer.error);
    }
  }

  /**
   * @param {{ question: string, context: unknown, returns: { safeParse: Function }, check?: boolean, brain?: string, skill?: string }} call
   */
  async function decide(call) {
    const key = `w${nextCall()}:decide`;
    const question = call.question;
    const check = call.check !== false;
    const shrunk = await opts.compactor.shrink({
      value: call.context,
      benchDir,
      seq: key,
      stepGoal: typeof question === 'string' ? question : 'decide',
    });
    const contextForPrompt = shrunk.full ? call.context : shrunk.text;
    const skill = resolveSkill(call.skill);
    const system = buildSystem({
      web: agent.meta?.web,
      identity,
      skill: skill ? { name: skill.name ?? '', body: skill.body ?? '' } : null,
      tools: [],
    });
    const spec = makerSpec(call.brain);
    let feedback = /** @type {string | null} */ (null);
    let attempt = 0;
    let rejects = 0;

    while (true) {
      const proposal = await askJournaled(state, {
        role: 'maker',
        spec,
        system,
        prompt: decidePrompt({ question, context: contextForPrompt, feedback }),
        schema: call.returns,
        schemaName: 'Decide',
        key: `${key}:${attempt}`,
        hands: 'none',
        cwd: benchDir,
      });
      emit({ type: 'decide', question, proposal, final: false });

      if (!check) return commitDecide(key, question, proposal);

      const verdict = await askJournaled(state, {
        role: 'checker',
        spec: checkerSpec(),
        system: buildCheckerSystem({ identity }),
        prompt: checkDecisionPrompt({
          question,
          context: contextForPrompt,
          proposal,
        }),
        schema: Verdict,
        schemaName: 'Verdict',
        key: `${key}:check:${attempt}`,
        hands: 'none',
        cwd: benchDir,
      });
      const approved = verdict?.approved === true;
      const verdictFeedback = typeof verdict?.feedback === 'string' ? verdict.feedback : '';
      emit({
        type: 'check',
        target: 'decision',
        approved,
        feedback: verdictFeedback,
      });
      if (approved) return commitDecide(key, question, proposal);

      rejects += 1;
      if (rejects > cycle.maxStepRejects) {
        return askHuman(key, question, proposal, verdictFeedback, call.returns);
      }
      feedback = verdictFeedback;
      attempt += 1;
    }
  }

  /**
   * @param {{ skill?: string, input?: unknown }} call
   */
  async function build(call) {
    const key = `w${nextCall()}:build`;
    const prior = journal.replay('ask', key);
    if (prior.hit) {
      const built = journal.replay('build', key);
      if (built.hit) return built.value;
      throw new ProtocolError(`missing build record for ${key}`);
    }

    const skill = resolveSkill(call.skill);
    const before = await snapshotFiles(benchDir);
    const text = await askJournaled(state, {
      role: 'maker',
      spec: makerSpec(undefined),
      system: buildSystemForBuild({
        identity,
        skill: skill ? { name: skill.name ?? '', body: skill.body ?? '' } : null,
      }),
      prompt: buildPrompt({ input: call.input }),
      key,
      hands: 'files',
      cwd: benchDir,
      readDirs: typeof skill?.dir === 'string' ? [skill.dir] : undefined,
    });
    const files = await diffFiles(benchDir, before);
    const summary = typeof text === 'string' ? text : asText(text);
    const value = { files, summary };
    emit({ type: 'build', files });
    journal.record('build', key, value);
    return value;
  }

  function log() {}

  try {
    const output = await workflow.run({
      input: parsed.data,
      tool,
      decide,
      build,
      bench: benchDir,
      log,
      signal,
    });
    return { status: 'done', output };
  } catch (err) {
    return failure(err);
  }
}
