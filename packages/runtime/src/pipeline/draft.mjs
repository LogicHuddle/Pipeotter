import { stringify } from 'yaml';
import { z } from 'zod';
import { copyName, editError, newAgent } from './edit-text.mjs';
import { MAX_TRIES, NAME } from './load.mjs';
import { STEP_ICONS } from './page/icons.js';

const text = z.string();

/** A pipeline with its new agents, before there are any files. It can name no tool and hold no code. */
export const DRAFT = z.strictObject({
  name: text,
  description: text,
  input: z.array(z.strictObject({ name: text, label: text })),
  agents: z.array(z.strictObject({ name: text, about: text, web: z.boolean().optional() })),
  steps: z.array(z.strictObject({
    id: text,
    agent: text.optional(),
    kind: z.enum(['ask', 'check', 'approve']),
    text,
    backTo: text.optional(),
    tries: z.number().optional(),
    beside: z.boolean().optional(),
    mayAsk: z.boolean().optional(),
    review: z.boolean().optional(),
    stage: text.optional(),
    icon: text.optional(),
    summary: text.optional(),
  })),
  output: text.optional(),
});

/** @typedef {import('zod').infer<typeof DRAFT>} Draft */

const MAX_ABOUT = 600;

const SYSTEM = `You design pipelines for Pipeotter. A pipeline takes a few texts from a person, passes them through steps, and gives one result. You only describe it; nothing runs now.

# Steps
Steps run from top to bottom. Each has an id, a kind and a text.
- "ask": an agent answers the text. It can only think and write. It cannot open files, post, send or buy anything.
- "check": an agent looks at earlier work and passes it or not. Use it only to judge something other than the one step before it, such as several results together, or when another agent has to judge, such as one that can look up facts. For the quality of one step, use review instead. backTo names an earlier "ask" step that does its work again with the notes, tries says how often (1 to ${MAX_TRIES}).
- "approve": the person looks at the text and says yes or no. It has no agent. backTo works as above, without tries. Add one only when the person asks to look at something, or to decide, before the run goes on.
In a text, {{input.NAME}} puts in what the person typed, and {{steps.ID.output}} the result of an earlier step. A step knows nothing else, so put in everything it needs.
- beside: true runs a step at the same time as the one before it. Such steps cannot use each other's results.
- mayAsk: true lets an "ask" step stop and ask the person for something that is missing.
- review: true on an "ask" step has a reviewer judge the work before the run goes on. The reviewer is the same agent in a second role. Work that does not pass is done again with the notes, at most twice. Use it where quality matters, such as the text a person will use, and not on every step: each review is one more paid call, and a step that is sent back twice costs six calls instead of one.
- stage starts a group of steps with this title; only on the first step of a group, never with beside. Use it for 5 steps or more.
- icon is one of: ${STEP_ICONS.join(', ')}.
- summary is at most 5 words for the card of the step.

# Agents
An agent has a name and an "about": who it is, how it works and its rules, as Markdown that starts with "# Who you are". Use an existing agent when it fits, by its name, and list only new ones under agents. Give each job that needs its own view its own agent; the agent of a "check" should not be the one who wrote the work.
- web: true lets a new agent search the web and open pages. Only for an agent that needs current facts, sources or a page the person gives.

# Rules
- Names and ids: small letters, digits and "-", starting with a letter.
- As few steps as the job needs, usually 2 to 7.
- Tell agents to say what they do not know and never to make up facts, numbers or sources.
- If the job needs something no step can do, such as posting or making a video file, end with the text a person needs to do it by hand, and say so in the description.
- A draft cannot start by itself at set times. If the job asks for that, say in the description that the times still have to be added to the file.
- description is one plain sentence. input lists what the person types, each with a short label. output is the final result; leave it out for that of the last step.
- Write in the language of the person.`;

/** @param {string} name */
const tidyName = (name) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+|-+$/g, '').slice(0, 64);

/**
 * Fit a draft into a project: agents that exist are used as they are, and the
 * name is a free one.
 * @param {Draft} draft
 * @param {{ agents: Iterable<string>, pipelines: Iterable<string> }} known
 * @returns {Draft}
 */
export function fitDraft(draft, { agents, pipelines }) {
  const taken = new Set(pipelines);
  const there = new Set(agents);
  const used = new Set(draft.steps.map((step) => step.agent));
  const name = tidyName(draft.name) || 'my-pipeline';
  return {
    ...draft,
    name: taken.has(name) ? copyName(name, taken) : name,
    agents: draft.agents.filter((agent) => used.has(agent.name) && !there.has(agent.name)),
  };
}

/**
 * The files of a draft, the agents first.
 * @param {Draft} draft
 * @returns {Array<{ file: string, text: string }>}
 */
export function draftFiles(draft) {
  // Names become paths, so nothing else may get there.
  for (const name of [draft.name, ...draft.agents.map((agent) => agent.name)]) {
    if (!NAME.test(name)) throw editError('not_valid', `"${name}" is not a name. Use small letters, digits and -, starting with a letter`);
  }
  const steps = draft.steps.map(({ id, agent, kind, text: work, backTo, tries, beside, mayAsk, review, stage, icon, summary }) => ({
    id,
    ...(kind !== 'approve' && { agent }),
    ...(stage && { stage }),
    ...(icon && { icon }),
    ...(summary && { summary }),
    ...(beside && { beside }),
    [kind]: work,
    ...(mayAsk && { may_ask: mayAsk }),
    ...(review && { review }),
    ...(backTo && { back_to: backTo }),
    ...(tries && { tries }),
  }));
  const input = Object.fromEntries(draft.input.map((item) => [item.name, item.label]));
  const pipeline = {
    name: draft.name,
    ...(draft.description && { description: draft.description }),
    ...(draft.input.length > 0 && { input }),
    steps,
    ...(draft.output && { output: draft.output }),
  };
  return [
    ...draft.agents.map(({ name, about, web }) => ({ file: `agents/${name}/AGENT.md`, text: newAgent(name, about, web) })),
    { file: `pipelines/${draft.name}.yaml`, text: stringify(pipeline, { lineWidth: 0 }) },
  ];
}

/**
 * Has Claude describe a pipeline. Writes nothing.
 * @param {object} options
 * @param {import('./load.mjs').Project} options.project
 * @param {{ ask: (spec: string, req: object) => Promise<any> }} options.brains
 * @param {(draft: Draft) => Promise<string[]>} options.check What would be wrong with it.
 * @param {string} options.cwd
 */
export function createDrafter({ project, brains, check, cwd }) {
  /** @type {AbortController | null} */
  let current = null;

  const fit = (/** @type {Draft} */ draft) =>
    fitDraft(draft, { agents: project.agents.keys(), pipelines: project.pipelines.keys() });

  /** @param {{ text: string, previous?: Draft, notes?: string }} request */
  function promptFor({ text: job, previous, notes }) {
    const agents = [...project.agents].map(([name, agent]) =>
      `## ${name}${agent.meta.web ? ' (can use the web)' : ''}\n${agent.identity.slice(0, MAX_ABOUT)}`);
    return [
      `# Existing agents\n${agents.join('\n\n') || 'None.'}`,
      `# Names already used for pipelines\n${[...project.pipelines.keys()].join(', ') || 'None.'}`,
      `# The job, in the person's words\n${job}`,
      previous && `# Your earlier draft\n${JSON.stringify(previous)}`,
      notes && `# What the person wants to be different\n${notes}`,
    ].filter(Boolean).join('\n\n');
  }

  return {
    fit,

    /**
     * @param {{ text: string, previous?: Draft, notes?: string }} request
     * @param {AbortSignal} [signal]
     * @returns {Promise<{ draft: Draft, costUsd: number }>}
     */
    async ask(request, signal) {
      if (current) throw editError('draft_busy', 'another draft is being written');
      const mine = new AbortController();
      current = mine;
      const stop = () => mine.abort();
      signal?.addEventListener('abort', stop);
      const [first] = project.agents.values();
      const spec = String(first?.meta.brains.maker ?? 'claude-code/sonnet');
      const prompt = promptFor(request);
      let costUsd = 0;
      let wrong = '';
      try {
        // One more try with what was wrong; then the person has to say more.
        for (let attempt = 0; attempt < 2; attempt += 1) {
          try {
            const reply = await brains.ask(spec, {
              role: 'fast', // Kept out of the sessions that can be resumed.
              system: SYSTEM,
              prompt: wrong ? `${prompt}\n\n# Your last answer could not be used\n${wrong}` : prompt,
              schema: DRAFT,
              schemaName: 'draft',
              hands: 'none',
              cwd,
              signal: mine.signal,
            });
            costUsd += reply.usage?.costUsd ?? 0;
            const draft = fit(reply.data);
            const problems = await check(draft);
            if (problems.length === 0) return { draft, costUsd };
            wrong = `${problems.join('\n')}\n\nThe answer was:\n${JSON.stringify(reply.data)}`;
          } catch (err) {
            const { code, message } = /** @type {{ code?: string, message: string }} */ (err);
            if (mine.signal.aborted) throw editError('draft_stopped', 'the draft was stopped');
            if (code !== 'bad_output') throw editError('draft_failed', message);
            wrong = message;
          }
        }
        throw editError('draft_failed', 'Claude did not find a pipeline that works. Describe the job in other words, or in smaller parts');
      } finally {
        signal?.removeEventListener('abort', stop);
        current = null;
      }
    },

    stop() {
      current?.abort();
    },
  };
}
