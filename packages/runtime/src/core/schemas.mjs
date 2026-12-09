import { z } from 'zod';

/** Maker plan. */
export const PlanReply = z.object({
  thinking: z.string(),
  steps: z.array(z.object({ id: z.string(), goal: z.string() })).min(1).max(20),
});

/** One maker turn while a plan step is in progress. */
export const StepReply = z.object({
  thinking: z.string(),
  action: z.enum(['tool_call', 'step_done', 'replan', 'give_up']),
  tool: z.string().nullable(), // when action = tool_call
  args: z.record(z.string(), z.unknown()).nullable(),
  summary: z.string().nullable(), // when action = step_done (one line)
  reason: z.string().nullable(), // when action = replan | give_up
});

/** Checker approve / reject. */
export const Verdict = z.object({ approved: z.boolean(), feedback: z.string() });

/** Final answer after a plan is finished. */
export const FinalReply = z.object({ answer: z.string() });

/** Freeform maker turn. */
export const FreeformReply = z.object({
  thinking: z.string(),
  action: z.enum(['tool_call', 'done']),
  tool: z.string().nullable(),
  args: z.record(z.string(), z.unknown()).nullable(),
  answer: z.string().nullable(),
});

/** Fast-role routing decision. */
export const TriageReply = z.object({
  needsAction: z.boolean(),
  kind: z.enum(['skill', 'workflow', 'none']),
  name: z.string().nullable(),
  input: z.record(z.string(), z.unknown()).nullable(),
  reason: z.string(),
});

/** Fast-role summary of a tool result or a step. */
export const SummaryReply = z.object({ summary: z.string() });
