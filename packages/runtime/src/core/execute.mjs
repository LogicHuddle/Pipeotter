import { BrainError, JournalDivergence, ProtocolError } from '../errors.mjs';
import { createJournal } from '../store/journal.mjs';
import { runWorkflow } from '../workflow/runner.mjs';
import { createCaps } from './caps.mjs';
import { createCompactor } from './compact.mjs';
import { askJournaled, runCycle } from './cycle.mjs';
import { createGates } from './gates.mjs';
import { buildSystem, chatPrompt } from './prompts/index.mjs';
import { triage } from './triage.mjs';

/**
 * @param {unknown} err
 * @returns {err is Error & { code: string }}
 */
function isCapsPaused(err) {
  if (!(err instanceof Error) || err.name !== 'CapsPaused') return false;
  const code = /** @type {{ code?: unknown }} */ (err).code;
  return typeof code === 'string' && code.startsWith('caps:');
}

/**
 * @param {unknown} err
 * @returns {{ status: 'paused' | 'failed', error: { code: string, message: string } }}
 */
function failureResult(err) {
  if (isCapsPaused(err)) {
    return { status: 'paused', error: { code: err.code, message: err.message } };
  }
  if (err instanceof ProtocolError) {
    return { status: 'failed', error: { code: 'protocol', message: err.message } };
  }
  if (err instanceof BrainError) {
    return { status: 'failed', error: { code: err.code, message: err.message } };
  }
  if (err instanceof JournalDivergence) {
    return {
      status: 'failed',
      error: { code: 'journal_divergence', message: err.message },
    };
  }
  const message = err instanceof Error ? err.message : String(err);
  return { status: 'failed', error: { code: 'internal', message } };
}

/**
 * @param {(event: object) => void} emit
 * @param {object} event
 */
function safeEmit(emit, event) {
  try {
    emit(event);
  } catch {
    // A failing emit must not hide the run result.
  }
}

/**
 * @param {string} reason
 */
function cantDoAnswer(reason) {
  return `I can't do that yet: ${reason}`;
}

/**
 * The chat reply for a finished workflow. A workflow may return `{ answer }`
 * to word it itself; otherwise its output is summarised without a brain call.
 * @param {string} name
 * @param {{ status: string, output?: unknown, error?: { code?: string, message?: string } }} result
 * @returns {string | null}
 */
export function workflowAnswer(name, result) {
  if (result.status === 'done') {
    const output = result.output;
    if (output && typeof output === 'object' && typeof output.answer === 'string') return output.answer;
    const detail = summariseOutput(output);
    return detail ? `Done: ${name} — ${detail}` : `Done: ${name}.`;
  }
  const why = result.error?.message || result.error?.code || 'unknown reason';
  if (result.status === 'failed') return `Couldn't finish ${name}: ${why}`;
  if (result.status === 'paused') return `Paused ${name}: ${why}`;
  return null;
}

/** @param {unknown} output */
function summariseOutput(output) {
  if (output == null) return '';
  if (typeof output !== 'object') return String(output).slice(0, 500);
  const parts = Object.entries(output).map(([key, value]) =>
    `${key}: ${typeof value === 'object' ? JSON.stringify(value) : String(value)}`);
  return parts.join(', ').slice(0, 500);
}

/**
 * Run one queued request to completion: triage, chat, skill, or workflow.
 * Job folders are kept; the folder is touched when the run ends and swept after `config.bench.keepDays`.
 * Chat benches stay.
 *
 * @param {object} options
 * @param {object} options.agent
 * @param {object} options.config
 * @param {{ ask: (spec: string, req: object) => Promise<object> }} options.brains
 * @param {{ forChat: (chatId: string) => Promise<string>, forJob: (runId: string) => Promise<string>, touch: (dir: string) => Promise<void> }} options.bench
 * @param {import('../store/db.mjs').Store} options.store
 * @param {import('./recall.mjs').Recall} options.recall
 * @param {import('../store/events.mjs').EventLog} options.events
 * @param {{ warn?: (msg: string, fields?: object) => void }} [options.log]
 * @param {Array<{ name: string, workflow: string, preapprove?: string[] | 'all' }>} [options.schedules]
 *   Schedule entries (default `config.schedules`). Only a run with `source: 'schedule'`
 *   whose `schedule` names an entry for the same workflow skips sign-off for that
 *   entry's `preapprove` tools. The sign-off handler runs after lockdown and
 *   policies, so those still win.
 * @param {(runId: string) => string[]} [options.allowed]
 *   Asked when a tool of a run with `source: 'pipeline'` needs sign-off: the tools
 *   that its pipeline allows. Without an answer, a person is asked.
 * @returns {(run: object, ctl: import('../store/runs.mjs').RunCtl) => Promise<{ status: string, output?: *, error?: { code: string, message: string } }>}
 */
export function createExecutor({
  agent: live,
  config,
  brains,
  bench,
  store,
  recall,
  events,
  log,
  schedules = Array.isArray(config.schedules) ? config.schedules : [],
  allowed,
}) {
  /**
   * The schedule whose pre-approval applies to this run, or null.
   * @param {object} run
   */
  function preapprovingSchedule(run) {
    if (run.source !== 'schedule' || run.kind !== 'workflow') return null;
    if (typeof run.schedule !== 'string') return null;
    // A workflow's own `meta.trigger.schedule` runs under the workflow's name and
    // never gets pre-approval, even if a config schedule borrows that name.
    const ownSchedule = live.workflows?.get?.(run.name)?.meta?.trigger?.schedule;
    if (run.schedule === run.name && ownSchedule != null && ownSchedule !== '') return null;
    return schedules.find(
      (entry) => entry?.name === run.schedule && entry.workflow === run.name,
    ) ?? null;
  }

  /**
   * What the pipeline of this run allows, or null. There is no `all` for a pipeline.
   * @param {object} run
   * @returns {{ preapprove: string[] } | null}
   */
  function allowedByPipeline(run) {
    if (run.source !== 'pipeline' || !allowed) return null;
    try {
      const preapprove = allowed(run.id);
      return Array.isArray(preapprove) ? { preapprove } : null;
    } catch (err) {
      log?.warn?.('allowed tools not read', { runId: run.id, message: err instanceof Error ? err.message : String(err) });
      return null;
    }
  }

  /**
   * @param {{ preapprove?: unknown } | null} by A schedule or a pipeline.
   * @param {string} tool
   */
  function isPreapproved(by, tool) {
    if (!by) return false;
    const list = by.preapprove;
    if (list === 'all') return true;
    return Array.isArray(list) && list.includes(tool);
  }

  /**
   * @param {object} current
   * @returns {string}
   */
  function inputText(current) {
    const text = current.input?.text;
    return typeof text === 'string' ? text : '';
  }

  /**
   * @param {string} chatId
   * @param {string} text
   * @param {string} answer
   */
  function recordExchange(chatId, text, answer) {
    recall.addTurn(chatId, 'user', text);
    recall.addTurn(chatId, 'assistant', answer);
    recall.remember({
      scope: 'chat:' + chatId,
      text: `User: ${text}\nAssistant: ${answer}`,
    });
  }

  /**
   * @param {object} run
   * @param {import('../store/runs.mjs').RunCtl} ctl
   */
  return async function execute(run, ctl) {
    // Its text can be edited meanwhile; that counts from the next run.
    const agent = { ...live };
    // The signal aborts when the runs stop. The store is closed after that.
    const emit = (event) => {
      if (ctl.signal?.aborted) return;
      ctl.emit(events.append(run.id, { ...event, runId: run.id }));
    };
    const benchDir = run.chatId
      ? await bench.forChat(run.chatId)
      : await bench.forJob(run.id);
    const gateConfig = config.gates && typeof config.gates === 'object' ? config.gates : {};
    const schedule = preapprovingSchedule(run);
    const gates = createGates({
      ...gateConfig,
      bench,
      whileRunning: (toolRun) => caps.whileWorking(toolRun),
      // Reached only after lockdown and policy checks (see gates.mjs).
      signoff: async ({ tool, args }) => {
        ctl.signal?.throwIfAborted();
        if (isPreapproved(schedule ?? allowedByPipeline(run), tool)) {
          emit({ type: 'signoff', tool, args, preapproved: true, ...(schedule && { schedule: schedule.name }) });
          return 'signed';
        }
        emit({ type: 'signoff', tool, args });
        return askPerson({
          kind: 'signoff',
          question: 'Sign off ' + tool + '?',
          payload: { tool, args },
        });
      },
    });
    const caps = createCaps(config.caps, { restore: run.caps ?? null });
    /**
     * Wait for a person. That time does not count towards the time limit unless
     * the run works meanwhile. The time until then is saved for a restart.
     * @param {{ kind: string, question: string, payload?: * }} question
     */
    function askPerson(question) {
      return caps.whileAsking(() => {
        ctl.saveCaps(caps.snapshot());
        return ctl.waitFor(question);
      });
    }
    /** Every brain call of this run goes through here, so that its time counts. */
    const runBrains = {
      // Only the agent itself goes on the web, not those who check or sum up its work.
      ask: (spec, req) => caps.whileWorking(() => brains.ask(spec, agent.meta.web && req.role === 'maker' ? { ...req, web: true } : req)),
    };
    const entries = createJournal(store, run.id);
    /** Every tool and brain call goes through here first, so a stopped run makes no new one. */
    const journal = {
      replay(kind, key) {
        ctl.signal?.throwIfAborted();
        return entries.replay(kind, key);
      },
      record(kind, key, value) {
        ctl.signal?.throwIfAborted();
        entries.record(kind, key, value);
      },
    };
    /** Fast-role calls count toward the caps but never tick iterations. */
    const charge = (usage) => {
      caps.charge(usage);
      const snap = caps.snapshot();
      emit({
        type: 'cost',
        costUsd: snap.costUsd,
        tokens: snap.tokens,
        iterations: snap.iterations,
        caps: caps.limits,
      });
      ctl.saveCaps(snap);
    };
    const compactor = createCompactor({
      brains: runBrains,
      charge,
      fastSpec: agent.meta.brains.fast,
      maxResultChars: config.compact.maxResultChars,
      emit,
    });
    const shared = {
      agent,
      brains: runBrains,
      gates,
      caps,
      journal,
      compactor,
      benchDir,
      config,
      emit,
      session: run.session ?? null,
      setSession(id) {
        shared.session = id;
        ctl.setSession(id);
      },
      saveCaps(snapshot) {
        ctl.saveCaps(snapshot);
      },
      signal: ctl.signal,
    };

    /** @type {{ status: string, output?: *, error?: { code: string, message: string } }} */
    let result;
    try {
      result = await dispatch(run.kind);
    } catch (err) {
      result = failureResult(err);
      safeEmit(emit, {
        type: 'error',
        code: result.error.code,
        message: result.error.message,
      });
    }

    try {
      await bench.touch(benchDir);
    } catch (err) {
      log?.warn?.('bench touch failed', {
        runId: run.id,
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return result;

    /**
     * @param {string} kind
     */
    async function dispatch(kind) {
      if (kind === 'auto') {
        const text = inputText(run);
        const decision = await triage({ agent, text, brains: runBrains, emit, charge });
        if (decision.kind === 'none') return finishCantDo(decision.reason);
        if (decision.kind === 'chat') return runChat(text);
        if (decision.kind === 'skill') return runSkill(decision.name, text);
        if (decision.kind === 'workflow') return runFlow(decision.name, decision.input, text);
        return finishCantDo('unknown triage reply');
      }
      if (kind === 'chat') {
        // Only the pipeline runner makes runs of this kind. What others ask for is `auto`.
        const { maker, checker } = agent.meta.brains;
        return runChat(inputText(run), run.input?.by === 'reviewer' ? checker : maker);
      }
      if (kind === 'skill') return runSkill(run.name, inputText(run));
      if (kind === 'workflow') return runFlow(run.name, run.input);
      return {
        status: 'failed',
        error: { code: 'internal', message: `unknown kind ${kind}` },
      };
    }

    /**
     * @param {string} reason
     */
    function finishCantDo(reason) {
      const answer = cantDoAnswer(reason);
      emit({ type: 'answer', text: answer });
      return { status: 'done', output: { answer } };
    }

    /**
     * @param {string} text
     * @param {string} [spec] The model that answers.
     */
    async function runChat(text, spec = agent.meta.brains.maker) {
      const chatId = typeof run.chatId === 'string' ? run.chatId : null;
      /** @type {unknown} */
      let value;
      try {
        value = await askJournaled(shared, {
          role: 'maker',
          spec,
          system: buildSystem({ identity: agent.identity ?? '', skill: null, tools: [], web: agent.meta.web }),
          prompt: chatPrompt({
            turns: chatId ? recall.turns(chatId) : [],
            memories: recall.search(text),
            text,
          }),
          key: 'chat',
          hands: 'none',
          cwd: benchDir,
        });
      } catch (err) {
        const failed = failureResult(err);
        safeEmit(emit, {
          type: 'error',
          code: failed.error.code,
          message: failed.error.message,
        });
        return failed;
      }
      const answer = typeof value === 'string' ? value : JSON.stringify(value ?? '');
      if (chatId) recordExchange(chatId, text, answer);
      emit({ type: 'answer', text: answer });
      return { status: 'done', output: { answer } };
    }

    /**
     * @param {string} name
     * @param {string} text
     */
    async function runSkill(name, text) {
      const skill = agent.skills?.get(name);
      if (!skill) {
        return {
          status: 'failed',
          error: { code: 'internal', message: `unknown skill "${name ?? ''}"` },
        };
      }
      const tools = skill.tools.map((toolName) => agent.tools.get(toolName));
      const outcome = await runCycle({
        ...shared,
        skill,
        task: text,
        tools,
      });
      if (
        typeof run.chatId === 'string'
        && outcome.status === 'done'
        && typeof outcome.output?.answer === 'string'
      ) {
        recall.addTurn(run.chatId, 'user', text);
        recall.addTurn(run.chatId, 'assistant', outcome.output.answer);
      }
      return outcome;
    }

    /**
     * @param {string} name
     * @param {unknown} input
     * @param {string | null} [text] the user message, when the run came from chat
     */
    async function runFlow(name, input, text = null) {
      const workflow = agent.workflows?.get(name);
      if (!workflow) {
        return {
          status: 'failed',
          error: { code: 'internal', message: `unknown workflow "${name ?? ''}"` },
        };
      }
      const result = await runWorkflow({
        ...shared,
        workflow,
        input,
        waitFor: askPerson,
      });
      // Tell the user how it ended; otherwise the chat shows nothing after sign-off.
      const answer = workflowAnswer(name, result);
      if (answer) {
        emit({ type: 'answer', text: answer });
        const ended = result.status === 'done' || result.status === 'failed';
        if (typeof run.chatId === 'string' && ended && !ctl.signal?.aborted) {
          recordExchange(run.chatId, text ?? `Run workflow ${name}`, answer);
        }
      }
      return result;
    }
  };
}
