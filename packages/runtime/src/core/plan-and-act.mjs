import { askJournaled } from './cycle.mjs';
import {
  buildCheckerSystem,
  buildSystem,
  buildTurnState,
  checkPlanPrompt,
  checkStepPrompt,
  finalInstruction,
  planInstruction,
  replanInstruction,
  stepInstruction,
} from './prompts/index.mjs';
import { FinalReply, PlanReply, StepReply, Verdict } from './schemas.mjs';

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
 * @param {{ id: string, goal: string }} step
 */
function cloneStep(step) {
  return { id: step.id, goal: step.goal };
}

/**
 * Plan-and-act strategy. Maker proposes, checker reviews, tools run through gates.
 * Returned failures do not throw; cap pauses and protocol errors do, and
 * `runCycle` catches them.
 *
 * @param {object} opts
 */
export async function planAndAct(opts) {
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
  let planVersion = 0;
  let replans = 0;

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
   * @param {object} schema
   * @param {string} schemaName
   */
  function askMaker(key, prompt, schema, schemaName) {
    return askJournaled(opts, {
      role: 'maker',
      spec: makerSpec,
      system: makerSystem,
      prompt,
      schema,
      schemaName,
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

  /**
   * @param {Array<{ id: string, goal: string }>} planSteps
   * @param {string | null} currentId
   */
  function emitPlan(planSteps, currentId) {
    opts.emit({
      type: 'plan',
      steps: planSteps.map((step) => ({
        id: step.id,
        goal: step.goal,
        state: planState(step.id, currentId),
      })),
    });
  }

  /**
   * @param {string} id
   * @param {string | null} currentId
   * @returns {'done' | 'current' | 'pending'}
   */
  function planState(id, currentId) {
    if (Object.hasOwn(stepSummaries, id)) return 'done';
    if (currentId != null && id === currentId) return 'current';
    return 'pending';
  }

  /**
   * @param {object} fields
   */
  function turn(fields) {
    return buildTurnState({
      task,
      stepSummaries,
      lastResult,
      ...fields,
    });
  }

  /**
   * @param {number} version
   * @param {Array<{ id: string, goal: string }>} proposed
   */
  async function checkPlan(version, proposed) {
    const verdict = await askChecker(
      `check-plan:${version}`,
      checkPlanPrompt({ task, plan: proposed, tools }),
    );
    opts.emit({
      type: 'check',
      target: 'plan',
      approved: verdict.approved,
      feedback: verdict.feedback,
    });
    return verdict;
  }

  /**
   * Revise the not-yet-finished steps, then run them through the plan checker.
   * @param {string} reason
   * @param {Array<{ id: string, goal: string }>} currentSteps
   * @returns {Promise<{ status: 'failed', error: { code: string, message: string } } | { steps: Array<{ id: string, goal: string }>, index: number }>}
   */
  async function doReplan(reason, currentSteps) {
    replans += 1;
    if (replans > cycle.maxReplans) {
      return failed('max_replans', 'too many replans');
    }
    const finished = currentSteps.filter((step) => Object.hasOwn(stepSummaries, step.id));
    /** @type {Array<{ id: string, goal: string }>} */
    let proposed = [];
    let rejects = 0;
    let instruction = replanInstruction(reason);
    /** @type {string | null} */
    let feedback = null;
    while (true) {
      planVersion += 1;
      const plan = await askMaker(
        `plan:${planVersion}`,
        turn({
          plan: proposed.length > 0 ? proposed : currentSteps.filter((step) => !Object.hasOwn(stepSummaries, step.id)),
          feedback,
          instruction,
        }),
        PlanReply,
        'PlanReply',
      );
      proposed = plan.steps.map(cloneStep);
      emitPlan([...finished, ...proposed], null);
      const verdict = await checkPlan(planVersion, proposed);
      if (verdict.approved) {
        return { steps: [...finished, ...proposed], index: finished.length };
      }
      rejects += 1;
      if (rejects > cycle.maxPlanRejects) {
        return failed('plan_rejected', verdict.feedback || 'plan rejected');
      }
      feedback = verdict.feedback;
      instruction = replanInstruction(reason);
    }
  }

  const first = await askMaker(
    'plan:0',
    turn({ plan: [], instruction: planInstruction() }),
    PlanReply,
    'PlanReply',
  );
  /** @type {Array<{ id: string, goal: string }>} */
  let steps = first.steps.map(cloneStep);
  emitPlan(steps, null);

  let planRejects = 0;
  while (true) {
    const verdict = await checkPlan(planVersion, steps);
    if (verdict.approved) break;
    planRejects += 1;
    if (planRejects > cycle.maxPlanRejects) {
      return failed('plan_rejected', verdict.feedback || 'plan rejected');
    }
    planVersion += 1;
    const revised = await askMaker(
      `plan:${planVersion}`,
      turn({
        plan: steps,
        feedback: verdict.feedback,
        instruction: planInstruction(),
      }),
      PlanReply,
      'PlanReply',
    );
    steps = revised.steps.map(cloneStep);
    emitPlan(steps, null);
  }

  let index = 0;
  while (index < steps.length) {
    const step = steps[index];
    lastResult = null;
    opts.emit({ type: 'step', stepId: step.id, state: 'started' });
    emitPlan(steps, step.id);

    let turnIndex = 0;
    let stepRejects = 0;
    /** @type {string | null} */
    let feedback = null;
    let toolErrors = 0;

    while (true) {
      const reply = await askMaker(
        `step:${step.id}:${turnIndex}`,
        turn({
          plan: steps,
          current: step,
          feedback,
          instruction: stepInstruction(step),
        }),
        StepReply,
        'StepReply',
      );

      if (reply.action === 'give_up') {
        return failed('gave_up', reply.reason || 'gave up');
      }

      if (reply.action === 'replan') {
        const outcome = await doReplan(reply.reason || 'replan', steps);
        if (outcome.status === 'failed') return outcome;
        steps = outcome.steps;
        index = outcome.index;
        break;
      }

      if (reply.action === 'step_done') {
        const summary = reply.summary
          ? reply.summary
          : await opts.compactor.summarizeStep({
              stepGoal: step.goal,
              value: lastResult && typeof lastResult === 'object' && lastResult !== null && 'text' in lastResult
                ? /** @type {{ text?: unknown }} */ (lastResult).text
                : lastResult,
            });
        stepSummaries[step.id] = summary;
        opts.emit({ type: 'step', stepId: step.id, state: 'done', summary });
        index += 1;
        break;
      }

      if (reply.action === 'tool_call') {
        const tool = tools.find((item) => item?.name === reply.tool);
        if (!tool) {
          lastResult = `Unknown tool "${reply.tool}". Use only the listed tools.`;
          feedback = null;
          toolErrors = 0;
          turnIndex += 1;
          continue;
        }

        if (tool.reversible === false || cycle.checkPolicy === 'all') {
          const verdict = await askChecker(
            `check-step:${step.id}:${turnIndex}`,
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
            turnIndex += 1;
            continue;
          }
        }

        opts.emit({
          type: 'tool_call',
          tool: tool.name,
          args: reply.args,
          reversible: tool.reversible,
        });

        const toolKey = `${step.id}:${turnIndex}:${tool.name}`;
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
          toolErrors = 0;
        } else if (result.error === 'gate_denied') {
          event.denied = { reason: result.reason };
          opts.emit(event);
          lastResult = `Denied (${result.reason}): ${result.message}`;
          toolErrors = 0;
        } else {
          opts.emit(event);
          const message = typeof result.message === 'string' ? result.message : 'tool failed';
          lastResult = `Tool error: ${message}`;
          toolErrors += 1;
          if (toolErrors >= 2) {
            const outcome = await doReplan(`tool failed: ${message}`, steps);
            if (outcome.status === 'failed') return outcome;
            steps = outcome.steps;
            index = outcome.index;
            break;
          }
        }

        feedback = null;
        turnIndex += 1;
        continue;
      }

      turnIndex += 1;
    }
  }

  const finalReply = await askMaker(
    'final',
    turn({
      plan: steps,
      instruction: finalInstruction(),
    }),
    FinalReply,
    'FinalReply',
  );
  const answer = finalReply.answer;
  opts.emit({ type: 'answer', text: answer });
  return { status: 'done', output: { answer } };
}
