# Appendix B — Prompts and reply schemas

All prompt builders live in `packages/runtime/src/core/prompts/`, one file per
builder, each a pure function returning a string. `{{x}}` marks an
interpolated value. Text outside `{{ }}` is exact copy: implement it verbatim
(trim trailing spaces; join sections with one blank line).

## B.0 How replies are structured

Every maker/checker/fast call that must return data passes a **reply schema**
(`req.schema`, a zod schema). The Claude driver converts it with
`z.toJSONSchema(schema)` and passes `--json-schema`; the CLI returns
`structured_output`, which is validated again with zod. Drivers without native
structured output append B.9 to the prompt and parse the first JSON object in
the text (`parseReply`, Task 9). Either way, callers only ever see validated
`data`.

Schemas (file `packages/runtime/src/core/schemas.mjs`, all exported):

```js
export const PlanReply = z.object({
  thinking: z.string(),
  steps: z.array(z.object({ id: z.string(), goal: z.string() })).min(1).max(20),
});
export const StepReply = z.object({
  thinking: z.string(),
  action: z.enum(['tool_call', 'step_done', 'replan', 'give_up']),
  tool: z.string().nullable(),          // when action = tool_call
  args: z.record(z.string(), z.unknown()).nullable(),
  summary: z.string().nullable(),       // when action = step_done (one line)
  reason: z.string().nullable(),        // when action = replan | give_up
});
export const Verdict = z.object({ approved: z.boolean(), feedback: z.string() });
export const FinalReply = z.object({ answer: z.string() });
export const FreeformReply = z.object({
  thinking: z.string(),
  action: z.enum(['tool_call', 'done']),
  tool: z.string().nullable(),
  args: z.record(z.string(), z.unknown()).nullable(),
  answer: z.string().nullable(),
});
export const TriageReply = z.object({
  needsAction: z.boolean(),
  kind: z.enum(['skill', 'workflow', 'none']),
  name: z.string().nullable(),
  input: z.record(z.string(), z.unknown()).nullable(),
  reason: z.string(),
});
export const SummaryReply = z.object({ summary: z.string() });
```

Invalid reply (fails zod) ⇒ the caller re-asks **once** with B.10 appended,
counting one caps iteration; a second failure is a protocol failure (Task 12
rules).

## B.1 `buildSystem({ identity, skill, tools })` — maker system prompt

Identical for every turn of a run.

```
{{identity}}

# Current skill: {{skill.name}}
{{skill.body}}

# Tools you may request
You cannot act directly. To act, request exactly one tool per reply; the
runtime runs it and tells you the result. Only these tools exist:

{{for each tool, sorted by name:}}
## {{tool.name}}{{tool.reversible ? '' : '  (irreversible: needs human sign-off)'}}
{{tool.description}}
Arguments (JSON Schema): {{JSON.stringify(z.toJSONSchema(tool.inputSchema))}}
{{end}}

# Rules
- Use only the tools listed above, with arguments that match their schema.
- Never invent tool results. Wait for the runtime to report them.
- If a tool is denied, read the reason. Explain it or choose another way;
  do not retry the same denied call.
- Keep "thinking" short and concrete.
- Reply only in the JSON shape you are asked for.
```

When `skill` is null (chat), omit the skill section. When `tools` is empty,
replace the whole Tools section with `You have no tools in this conversation.`

## B.2 `buildCheckerSystem({ identity })` — checker system prompt

```
{{identity}}

# Your role: checker
You review another assistant's work before it takes effect. You do not do the
work yourself. Approve only when the proposal is correct, complete, safe, and
follows the house rules above. When you reject, say exactly what must change
in one or two sentences.
Reply only in the JSON shape you are asked for.
```

## B.3 `buildTurnState({ task, plan, stepSummaries, current, lastResult, feedback })`

Used as the user prompt of every maker turn (spec §5.13a). Plan checklist
markers: `[x]` done, `[>]` current, `[ ]` pending, `[!]` failed.

```
# Task
{{task}}

# Plan
{{for each step: marker + ' ' + step.id + '. ' + step.goal}}

# Finished steps
{{for each summary: '- ' + step.id + ': ' + summary}}      (omit section if none)

# Latest result{{lastResult.full ? '' : ' (summarised)'}}
{{lastResult.text}}                                          (omit section if none)

# Checker feedback
{{feedback}}                                                  (omit section if none)

# Now
{{instruction}}
```

`instruction` per call site:

| Call | instruction |
|---|---|
| plan (B.4) | `Write a plan of 1 to 20 short steps that completes the task using the tools available.` |
| step (B.5) | `Work on step {{current.id}}: {{current.goal}}. Request a tool, mark the step done with a one-line summary, ask to replan, or give up with a reason.` |
| replan (B.6) | `The plan needs to change because: {{reason}}. Write a new plan for the remaining work. Keep finished steps out of it.` |
| final (B.7) | `All steps are finished. Write the final answer for the user.` |

## B.4 Plan → reply `PlanReply`
Turn state with plan instruction; `plan` section shows `(no plan yet)`.

## B.5 Step → reply `StepReply`

## B.6 Replan → reply `PlanReply`

## B.7 Final → reply `FinalReply`

## B.8 Checker prompts → reply `Verdict`

Check plan:
```
# Task
{{task}}

# Proposed plan
{{numbered steps}}

# Tools available
{{tool names and one-line descriptions}}

Does this plan complete the task correctly and safely, using only the tools
available? Approve or reject with feedback.
```

Check step (irreversible or `checkPolicy: 'all'`):
```
# Task
{{task}}

# Step
{{step.id}}. {{step.goal}}

# Proposed action
Tool: {{tool}}{{reversible ? '' : ' (irreversible)'}}
Arguments: {{JSON.stringify(args, null, 2)}}

# Relevant results so far
{{stepSummaries as bullets, or "(none)"}}

Is this exact action correct and safe to perform now? Approve or reject with
feedback.
```

Check decision (workflow `decide()`):
```
# Question
{{question}}

# Context
{{JSON.stringify(context, null, 2) after compaction}}

# Proposed answer
{{JSON.stringify(proposal, null, 2)}}

Is this answer correct given the context? Approve or reject with feedback.
```

## B.9 JSON fallback (drivers without native structured output)

```
Reply with one JSON object only, no prose, matching this JSON Schema:
{{JSON.stringify(z.toJSONSchema(schema))}}
```

## B.10 Correction after an invalid reply

```
Your previous reply was not valid: {{zod error message, first 3 issues}}.
Reply again with JSON matching the required shape exactly.
```

## B.11 Freeform turn → reply `FreeformReply`

System = B.1. User prompt = B.3 with no Plan section and instruction:
`Continue the task. Request one tool, or finish with the final answer.`

## B.12 Triage (fast role) → reply `TriageReply`

System:
```
You route requests for an assistant. Decide whether the request needs an
action. If it does, pick exactly one skill or workflow from the catalog whose
description fits; if none fits, answer kind "none" with the reason. If it is a
plain question or conversation, set needsAction false and kind "none".
For a workflow, fill "input" from the request so it matches the workflow's
input schema; use null for anything not stated.
Reply only in the JSON shape you are asked for.
```

User:
```
# Catalog
{{for each skill: '- skill ' + name + ': ' + description}}
{{for each request-triggered workflow: '- workflow ' + name + ': ' + description + '\n  input schema: ' + JSON schema}}

# Request
{{text}}
```

## B.13 Decide (maker role) → reply = the workflow's `returns` schema

System = B.1 with `skill` = the `decide({ skill })` skill if given (else none)
and **no tools** (`You have no tools in this conversation.`).

User:
```
# Question
{{question}}

# Context
{{JSON.stringify(context, null, 2) after compaction}}

{{feedback ? '# Checker feedback\n' + feedback : ''}}

Answer the question in the JSON shape you are asked for.
```

## B.14 Build (maker role, `hands: 'files'`) — no schema; reads `text`

System = B.1 with the build skill, tools section replaced by:
```
# Files
You may read and write files in the current folder only, using your file
tools. Write every file the task needs, then reply with a one-paragraph
summary of what you wrote.
```
User = `JSON.stringify(input, null, 2)` under a `# Input` heading, plus
`# Checker feedback` when retrying.

## B.15 Summaries (fast role) → reply `SummaryReply`

Result summary:
```
Summarise this tool result for someone working on: "{{stepGoal}}".
Keep every fact, number, id, name and URL they may need. At most 1500
characters.

{{first 60000 characters of the result}}
```

Step summary: same, but `At most 200 characters, one line.`

## B.16 Chat (no action) — maker role, no schema

System = B.1 with no skill and no tools. User:
```
# Recent conversation
{{last 20 turns as "User: …" / "Assistant: …"}}

# Things you remember
{{top 5 recall matches as bullets}}            (omit section if none)

# Message
{{text}}
```
