import { triagePrompts } from './prompts/index.mjs';
import { TriageReply } from './schemas.mjs';
import { BrainError } from '../errors.mjs';

/**
 * First three zod issues, as `path: message` joined by `; `.
 * @param {unknown} error
 * @returns {string}
 */
function formatIssues(error) {
  if (typeof error === 'string') return error;
  const issues = /** @type {{ issues?: Array<{ path?: Array<string | number>, message?: string }> } | null} */ (
    error
  )?.issues;
  if (Array.isArray(issues) && issues.length > 0) {
    return issues
      .slice(0, 3)
      .map((issue) => {
        const path = (issue.path ?? []).map((segment) => String(segment)).join('.');
        const message = issue.message ?? 'invalid';
        return path ? `${path}: ${message}` : message;
      })
      .join('; ');
  }
  if (error instanceof Error && error.message) return error.message;
  return String(error ?? 'invalid');
}

/**
 * @param {unknown} workflow
 */
function workflowMeta(workflow) {
  const record = /** @type {{ meta?: Record<string, unknown> }} */ (workflow);
  return /** @type {{ name?: string, inputSchema?: import('zod').ZodType, trigger?: { onRequest?: boolean } }} */ (
    record.meta ?? record
  );
}

/**
 * @param {unknown} workflow
 */
function isRequestTriggered(workflow) {
  const trigger = workflowMeta(workflow).trigger;
  if (trigger == null) return true;
  return trigger.onRequest !== false;
}

/**
 * @param {Record<string, unknown>} input
 */
function dropNullValues(input) {
  /** @type {Record<string, unknown>} */
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== null) out[key] = value;
  }
  return out;
}

/**
 * @param {unknown} err
 * @returns {string}
 */
function brainFailureMessage(err) {
  if (err instanceof BrainError) return err.message;
  if (err instanceof Error) return err.message;
  return String(err);
}

/**
 * Route a user request to a skill, workflow, chat, or no match.
 *
 * @param {{ agent: { meta?: { brains?: { fast?: string } }, skills?: Map<string, unknown>, workflows?: Map<string, unknown> }, text: string, brains: { ask: (spec: string, req: object) => Promise<{ data?: unknown }> }, emit?: (evt: object) => void, charge?: (usage: object) => void }} input
 * @returns {Promise<{ kind: 'skill', name: string } | { kind: 'workflow', name: string, input: unknown } | { kind: 'chat' } | { kind: 'none', reason: string }>}
 */
export async function triage({ agent, text, brains, emit = () => {}, charge = () => {} }) {
  const skillCount = agent.skills?.size ?? 0;
  const workflowCount = agent.workflows?.size ?? 0;
  if (skillCount === 0 && workflowCount === 0) {
    return { kind: 'chat' };
  }

  const fastSpec = agent.meta?.brains?.fast ?? 'claude-code/haiku';
  const { system, prompt } = triagePrompts({ agent, text });

  /** @type {{ needsAction: boolean, kind: 'skill' | 'workflow' | 'none', name: string | null, input: Record<string, unknown> | null, reason: string }} */
  let reply;
  try {
    const result = await brains.ask(fastSpec, {
      role: 'fast',
      system,
      prompt,
      session: null,
      cwd: process.cwd(),
      hands: 'none',
      schema: TriageReply,
      schemaName: 'TriageReply',
      onEvent(evt) {
        if (evt && typeof evt === 'object' && /** @type {{ kind?: string }} */ (evt).kind === 'thinking') {
          emit({
            type: 'thinking',
            role: 'fast',
            callId: 'triage',
            text: /** @type {{ text?: string }} */ (evt).text ?? '',
          });
        }
      },
    });
    reply = /** @type {import('zod').infer<typeof TriageReply>} */ (result.data);
    charge(result.usage ?? {});
  } catch (err) {
    return { kind: 'none', reason: `triage unavailable: ${brainFailureMessage(err)}` };
  }

  if (!reply.needsAction) {
    return { kind: 'chat' };
  }
  if (reply.kind === 'none') {
    return { kind: 'none', reason: reply.reason };
  }

  const name = reply.name;
  if (reply.kind === 'skill') {
    if (typeof name !== 'string' || !agent.skills?.has(name)) {
      return { kind: 'none', reason: `unknown "${name ?? ''}"` };
    }
    return { kind: 'skill', name };
  }

  if (reply.kind === 'workflow') {
    if (typeof name !== 'string') {
      return { kind: 'none', reason: `unknown "${name ?? ''}"` };
    }
    const workflow = agent.workflows?.get(name);
    if (!workflow || !isRequestTriggered(workflow)) {
      return { kind: 'none', reason: `unknown "${name}"` };
    }
    const schema = workflowMeta(workflow).inputSchema;
    const cleaned = dropNullValues(reply.input ?? {});
    const parsed = schema?.safeParse(cleaned);
    if (!parsed?.success) {
      return {
        kind: 'none',
        reason: `missing or invalid input: ${formatIssues(parsed?.error ?? 'invalid input')}`,
      };
    }
    return { kind: 'workflow', name, input: parsed.data };
  }

  return { kind: 'none', reason: reply.reason || 'unknown triage reply' };
}