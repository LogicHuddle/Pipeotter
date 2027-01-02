import { askJournaled } from './cycle.mjs';
import {
  buildCheckerSystem,
  buildSystem,
  buildTurnState,
  checkStepPrompt,
  freeformInstruction,
} from './prompts/index.mjs';
import { FreeformReply, Verdict } from './schemas.mjs';

const CYCLE_DEFAULTS = {
  maxPlanRejects: 2,
  maxStepRejects: 2,
  maxReplans: 3,
  checkPolicy: 'irreversible',
};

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
 * @param {unknown} lastResult
 * @returns {unknown}
 */
function summaryValue(lastResult) {
  if (
    lastResult &&
    typeof lastResult === 'object' &&
    lastResult !== null &&
    'text' in lastResult
  ) {
    return /** @type {{ text?: unknown }} */ (lastResult).text;
  }
  return lastResult;
}

/**
 * Freeform strategy. Maker loops tool calls until it finishes. Irreversible
 * calls are checked first. Returned failures do not throw; cap pauses and
 * protocol errors do, and `runCycle` catches them.
 *
 * @param {object} opts
 * @returns {Promise<{ status: 'done' | 'failed', output?: { answer: string }, error?: { code: string, message: string } }>}
 */
export async function freeform(opts) {
  const cycle = { ...CYCLE_DEFAULTS, ...(opts.config?.cycle ?? {}) };
  const makerSpec = opts.skill.brains?.maker ?? opts.agent.meta.brains.maker;
  const checkerSpec = opts.skill.brains?.checker ?? opts.agent.meta.brains.checker;
  const identity = opts.agent.identity ?? '';
  const tools = opts.tools ?? [];
  const skill = opts.skill;
  const task = opts.task;
  const makerSystem = buildSystem({
    web: opts.agent.meta?.web,
    identity,
    skill: { name: skill.name, body: skill.body },
    tools,
  });
  const checkerSystem = buildCheckerSystem({ identity });
  const hands = skill.hands === 'files' ? 'files' : 'none';

  /** @type {Record<string, string>} */
  const stepSummaries = {};
  /** @type {unknown} */
  let lastResult = null;
  /** @type {string | null} */
  let feedback = null;
  let stepRejects = 0;
  let n = 0;

  /**
   * @param {string} code
   * @param {string} message
   */
  function failed(code, message) {
    const error = { code, message };
    opts.emit({ type: 'error', code, message });
    return { status: 'failed', error };
  }

  /**
   * @param {string} key
   * @param {string} prompt
   */
  function askMaker(key, prompt) {
    return askJournaled(opts, {
      role: 'maker',
      spec: makerSpec,
      system: makerSystem,
      prompt,
      schema: FreeformReply,
      schemaName: 'FreeformReply',
      key,
      hands,
      cwd: opts.benchDir,
    });
  }

  /**
   * @param {string} key
   * @param {string} prompt
   */
  function askChecker(key, prompt) {
    return askJournaled(opts, {
      role: 'checker',
      spec: checkerSpec,
      system: checkerSystem,
      prompt,
      schema: Verdict,
      schemaName: 'Verdict',
      key,
      hands: 'none',
      cwd: opts.benchDir,
    });
  }

  while (true) {
    const step = { id: `t${n}`, goal: task };
    const reply = await askMaker(
      `turn:${n}`,
      buildTurnState({
        task,
        plan: null,
        stepSummaries,
        lastResult,
        feedback,
        instruction: freeformInstruction(),
      }),
    );

    if (reply.action === 'done') {
      const answer = typeof reply.answer === 'string' ? reply.answer : '';
      opts.emit({ type: 'answer', text: answer });
      return { status: 'done', output: { answer } };
    }

    if (reply.action !== 'tool_call') {
      n += 1;
      continue;
    }

    const tool = tools.find((item) => item?.name === reply.tool);
    if (!tool) {
      lastResult = `Unknown tool "${reply.tool}". Use only the listed tools.`;
      feedback = null;
      n += 1;
      continue;
    }

    if (tool.reversible === false || cycle.checkPolicy === 'all') {
      const verdict = await askChecker(
        `check-step:${step.id}:${n}`,
        checkStepPrompt({
          task,
          step,
          tool: reply.tool,
          args: reply.args,
          reversible: tool.reversible,
          stepSummaries,
        }),
      );
      opts.emit({
        type: 'check',
        target: 'step',
        approved: verdict.approved,
        feedback: verdict.feedback,
      });
      if (!verdict.approved) {
        stepRejects += 1;
        if (stepRejects > cycle.maxStepRejects) {
          return failed('step_rejected', verdict.feedback || 'step rejected');
        }
        feedback = verdict.feedback;
        n += 1;
        continue;
      }
    }

    opts.emit({
      type: 'tool_call',
      tool: tool.name,
      args: reply.args,
      reversible: tool.reversible,
    });

    const toolKey = `${step.id}:${n}:${tool.name}`;
    const replayed = opts.journal.replay('tool', toolKey);
    const result = replayed.hit
      ? replayed.value
      : await opts.gates.execute(tool, {
          args: reply.args,
          benchDir: opts.benchDir,
          signal: opts.signal,
        });
    if (!replayed.hit) opts.journal.record('tool', toolKey, result);

    /** @type {{ type: string, tool: string, ok: boolean, preview: string, denied?: { reason: string }, savedTo?: string }} */
    const event = {
      type: 'tool_result',
      tool: tool.name,
      ok: result.ok === true,
      preview: previewOf(result).slice(0, 500),
    };

    if (result.ok === true) {
      const shrunk = await opts.compactor.shrink({
        value: result.value,
        benchDir: opts.benchDir,
        seq: toolKey,
        stepGoal: step.goal,
      });
      if (shrunk.savedTo) event.savedTo = shrunk.savedTo;
      opts.emit(event);
      lastResult = shrunk;
    } else if (result.error === 'gate_denied') {
      event.denied = { reason: result.reason };
      opts.emit(event);
      lastResult = `Denied (${result.reason}): ${result.message}`;
    } else {
      opts.emit(event);
      const message = typeof result.message === 'string' ? result.message : 'tool failed';
      lastResult = `Tool error: ${message}`;
    }

    stepSummaries[step.id] = await opts.compactor.summarizeStep({
      stepGoal: step.goal,
      value: summaryValue(lastResult),
    });
    feedback = null;
    n += 1;
  }
}
