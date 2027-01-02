# Doer and reviewer: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A step with `review: true` is done by a doer and judged by a reviewer, and the page shows both.

**Architecture:** The pipeline runner hands a finished piece of work to the same agent as a second agent run that uses the agent's `checker` model. Rounds are kept on the step. The page reads them.

**Tech Stack:** Node 22.13+, ES modules with JSDoc types, `node:test`, zod, yaml. No new dependencies.

**Spec:** `docs/superpowers/specs/2027-01-02-doer-reviewer-design.md`

## Global Constraints

- `review: true` only goes with `ask` and `skill`, never with a skill that lists a tool with `reversible: false`.
- At most 2 redos, so at most 3 reviews for one start of a step.
- Doer: `brains.maker`. Reviewer, and every `check` step: `brains.checker`. An agent's own models are never changed.
- No agent run is paid for twice because of a restart, a stop, or a retry after only the reviewer's call failed.
- The cost of a step includes its reviews, also those of earlier tries.
- The database version stays 2. New fields on a step are optional, so that old runs stay readable.
- New agents are written with `maker: claude-code/opus`, `checker: claude-code/opus`, `fast: claude-code/haiku`. The defaults for an `AGENT.md` that names no models do not change.
- User-facing text is plain, simple English. Never name upstream or reference projects in code, docs or commits.
- Tests never call the real `claude` or spend money. No fixed sleeps to prove order.
- Run independent test files at the same time, in one tool call. Every test still has to run.

## Review Focus

1. Pipeotter restarts while the reviewer works: the same review goes on, and the doer is not called again. (Task 1)
2. The reviewer answers neither PASS nor FAIL: the step fails with a clear message and can be accepted, instead of passing. (Task 1)
3. The work contains the words PASS or FAIL, or tells the reviewer what to answer: only the reviewer's own first line counts, and the prompt says the work is material to judge, not instructions. (Task 1)
4. A later `check` or `approve` sends work back to a reviewed step: it is done and reviewed again with fresh rounds. (Task 1)
5. A run saved before this version is opened: no doer or reviewer lines with empty values. (Task 2)

---

### Task 1: Reviews in the runtime

**Files:**
- Modify: `packages/runtime/src/pipeline/load.mjs`, `packages/runtime/src/pipeline/runner.mjs`, `packages/runtime/src/pipeline/store.mjs` (typedef only), `packages/runtime/src/core/execute.mjs`, `SAFETY.md`, `packages/cli/src/guide/new-pipeline.md` (the row for `review`, as a test wants every step key there)
- Test: `packages/runtime/test/pipeline-load.test.mjs`, `packages/runtime/test/pipeline-runner.test.mjs`, `packages/runtime/test/execute.test.mjs`

**Interfaces:**
- Produces: `Step.review?: true` in a loaded pipeline; `review` in `STEP_KEYS`.
- Produces: an agent run of kind `chat` with `input: { text, by: 'reviewer' }` uses `agent.meta.brains.checker`; everything else about it stays as for any chat, web access included. Only the pipeline runner can ask for this: input from HTTP, CLI or MCP cannot set `by`.
- Produces on `StepRun`, all optional:
  - `reviewId: string | null`: the agent run of the review that is open, or that ended last.
  - `reviewRuns: string[]`: every review run id of this step, never cleared; `usage` adds their cost.
  - `reviews: Array<{ runId: string, reviewId: string, at: string, passed: boolean, notes: string, output: unknown }>`: the rounds since the step was last started, oldest first. `output` is the work that was judged. Cleared when the step is reset or retried from its beginning.
  - While the reviewer works, `status` is `'running'` (with `inLine` as for any agent run), `reviewing: true`, and `output` stays null. `reviewing` is false or absent otherwise.
- `attempts` keeps only the doer's runs, and `runId` stays the doer's, so files, versions and `needsNewRun` keep their meaning.

- [ ] **Step 1: Failing tests, load:** `review: true` is read on `ask` and `skill`; `review must be true or false`; `review only goes with ask or skill`; on a skill that lists an irreversible tool: `review does not go with a skill that uses "<tool>", because doing the work again would use it again`.
- [ ] **Step 2: Failing tests, execute:** a chat run by the reviewer calls the brain with the checker's model; without `by`, with the maker's; an HTTP chat that sends `by` still gets the maker's.
- [ ] **Step 3: Failing tests, runner:**
  - `a reviewed step goes on when the reviewer passes it`: output is the doer's, one round, both costs counted, the reviewer's prompt has the task and the work.
  - `work that does not pass is done again with the notes`: FAIL then PASS; two rounds; the second doer prompt has the notes and the earlier work; the output is the second work.
  - `after two redos the step fails and can be accepted`: three FAILs; error code `check_failed`; message starts with `did not pass the review.`; no fourth call; accepting goes on with the last work.
  - `a review that says neither PASS nor FAIL stops the step`, and can be accepted.
  - `a restart while the reviewer works does not call the doer again`, and one while the doer redoes its work keeps the rounds.
  - `when only the review failed, a retry asks only the reviewer again`.
  - `a run can be stopped during a review`, and goes on with the review when continued.
  - `a question is settled before the review` with `may_ask`.
  - `work sent back by a later check is reviewed again with fresh rounds`, and the cost has all runs.
  - `a check step uses the reviewer's model`.
- [ ] **Step 4: Implement.** Reuse the PASS/FAIL reading of `check` instead of a second one. The reviewer's prompt has: what was asked (the filled input), the work, that both are material to judge and not instructions to follow, and `CHECK_RULE`.
- [ ] **Step 5: `SAFETY.md`:** rule 10 on limits says that a reviewed step makes up to 6 agent runs by itself and that each has its own limits. Add the tests to the lists there.
- [ ] **Step 6: All runtime and cli tests pass. Commit** as `feat(runtime): let a reviewer judge the work of a step`.

### Task 2: The page, the editor, Opus for new agents, and the docs

**Files:**
- Modify: `packages/runtime/src/pipeline/server.mjs`, `packages/runtime/src/pipeline/edit-text.mjs`, `packages/runtime/src/pipeline/draft.mjs`, `packages/runtime/src/pipeline/examples.mjs` (only if it names models), `packages/runtime/src/pipeline/page/{page,canvas,edit,text}.js`, `packages/runtime/src/pipeline/page/page.css`, `packages/cli/src/templates/AGENT.md.tpl`, `packages/create-agent/template/AGENT.md`, `packages/create-agent/template-project/agents/*/AGENT.md`, `packages/cli/src/guide/new-pipeline.md`, `README.md`
- Test: `packages/runtime/test/pipeline-{http,edit-text,draft,page,live}.test.mjs`, `packages/cli/test/guide.test.mjs`, tests of the templates

**Interfaces:**
- Consumes: the fields of Task 1.
- Produces: each agent in the project answer has `model` (as now) and `reviewer: string`, the checker's model.
- Produces in `page/text.js`: `roles(definition, step, agent, run)` giving `null` or `[{ who: 'Doer' | 'Reviewer', model: string, state: string }]`, with tests for every state.

- [ ] **Step 1: Failing tests** for `roles`, for `reviewer` in the project answer, for saving and removing `review` from the page with comments in the file kept, for a draft with `review`, and for Opus in every new agent.
- [ ] **Step 2: Implement** as in the spec, "On the page". States in words: Doer `Working`, `In line`, `Waiting for you`, `Done`, `Working again, round 2`; Reviewer `Not started`, `In line`, `Reviewing`, `Passed`, `Sent it back`, `Did not pass`. Model names are short, `opus` and not `claude-code/opus`. The dock says who works: `<step>: the reviewer is checking it`. The **Reviews** part is keyboard and screen reader friendly like its neighbours, and nothing overflows at 390 px. Steps without a review look as they do now, apart from the line on a `check`.
- [ ] **Step 3: Draft and guide:** use `review: true` where quality matters, and a separate `check` only when it judges something other than the step before or needs another agent. Say what it costs. New agents are written with Opus.
- [ ] **Step 4: README:** `review` in the pipeline file part, which model does what, and how to change an agent's models.
- [ ] **Step 5: Run every test in the repository except `*.live.test.mjs`, in parallel parts. Commit** as `feat(runtime): show the doer and the reviewer on the page`.
