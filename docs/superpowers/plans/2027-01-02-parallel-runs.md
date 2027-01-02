# Runs at the same time: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Up to three pipeline runs work at once, including several runs of one pipeline.

**Architecture:** The pipeline runner keeps a map of active runs instead of one, and starts runs from its queue while fewer than `maxActive` of them are working. Each agent keeps its own queue, whose limit rises with `maxActive` in a project.

**Tech Stack:** Node 22.13+, ES modules with JSDoc types, `node:test`, node:sqlite. No new dependencies.

**Spec:** `docs/superpowers/specs/2027-01-02-create-pipeline-with-claude-design.md`, Part 4 only.

## Global Constraints

- `maxActive` is a whole number from 1 to 20, default 3, set in `pipeotter.config.mjs`.
- A run counts toward `maxActive` unless at least one of its steps waits for a person and none of its steps is running.
- An answered run goes on at once, even above the limit. Runs that had started before a restart all go on at once; queued ones stay in line.
- No agent run is ever paid for twice because of a restart, a stop or another run.
- An agent's own `runs.concurrency` always wins. Otherwise an agent in a project gets the larger of 2 and `maxActive`.
- The database version stays 2. A new field on a step must be optional, so that old runs stay readable.
- User-facing text is plain, simple English. Never name upstream or reference projects in code, docs or commits.
- Tests never call the real `claude` or spend money. No fixed sleeps to prove order: use held replies, as the runner tests do.
- Run independent test files at the same time, in one tool call. Every test still has to run.

## Review Focus

1. Two runs wait for an answer at once: each answer reaches only its own run. (Task 1)
2. One run is stopped while others work: the others go on, and the next in line starts. (Task 1)
3. A run fails or cannot be saved: its place is freed and the line moves on. (Task 1)
4. A run is retried from inside an update listener, before its old work has been cleaned up: it runs once, not twice. (Task 1)
5. `maxActive: 0`, `"3"` or `2.5`: `validate` and start say what is allowed, in one plain line. (Task 2)

---

### Task 1: The runner works on several runs

**Files:**
- Modify: `packages/runtime/src/pipeline/runner.mjs`, `packages/runtime/src/pipeline/store.mjs` (typedef only)
- Test: `packages/runtime/test/pipeline-runner.test.mjs`

**Interfaces:**
- Produces: `createPipelineRunner({ agents, store, log, maxActive = 3 })`; the returned methods keep their signatures.
- Produces: `StepRun.inLine?: boolean`, true while the step's agent run is queued in its agent. `status` stays `'running'` meanwhile. It is false or absent once the agent works, and after the step ended, was stopped or was reset.

- [ ] **Step 1: Write failing tests**, in the style of the file (`boot`, `until`, held promises as replies). `boot` takes `maxActive`. Each test's name and what it asserts:
  - `up to maxActive runs work at the same time, also of one pipeline`: with `maxActive: 2` and three runs of one pipeline, two have a running step at once and the third is `queued`; when the first ends the third starts; all end with their own output.
  - `a run that waits for a person gives up its place, and goes on above the limit once answered`: `maxActive: 1`; the first run waits for a sign-off, the second starts; the first is answered and both work at once.
  - `a run keeps its place while a step beside the waiting one still works`: `maxActive: 1`.
  - `two waiting runs each get their own answer`, both for a sign-off and for an `approve` step; a question id of one run is refused for the other with `stale_question`.
  - `stopping one run leaves the others working and lets the next one start`.
  - `a run that fails, or cannot be saved, makes room for the next one`.
  - `events reach the run and step they belong to when two runs use one agent`.
  - `a step waiting for its agent is marked as in line`: two runs, `configs` with `runs: { concurrency: 1 }`; the second run's step has `inLine` true, then not once it works.
  - `after a restart every started run goes on at once, and queued ones stay in line`: start four runs with `maxActive: 2`, where one waits for a person, one is working and is held, and at least one is queued; restart with `maxActive: 1`; the waiting one can be answered, the brain is not called again for finished steps, and everything ends.
  - `a run retried while its failure is being told runs once`.
- [ ] **Step 2: Run them and see them fail for the right reason.** `node --test packages/runtime/test/pipeline-runner.test.mjs`
- [ ] **Step 3: Implement.** Replace `activeId` and `active` with `Map<string, Active>` by run id. Starting more runs from inside `observe` or a listener must not run inside an agent's queue: defer it. A run id is never in the map twice. `resume()` starts every unfinished run whose status is not `queued`, whatever the limit, and puts the queued ones in line in their order. `stop()` clears the watches of all active runs.
- [ ] **Step 4: Update the older tests that say one run is active at a time** (`one run is active at a time, and a waiting run keeps its place` and `after a restart an active run comes before an older one that was retried`, and any other that relies on it). Pass `maxActive: 1` where the order is what the test is about, and change what the spec changed. Do not weaken another test.
- [ ] **Step 5: All of `packages/runtime/test/pipeline-*.test.mjs` pass. Commit** as `feat(runtime): work on several pipeline runs at once`.

### Task 2: The setting, the agents, the page and the docs

**Files:**
- Modify: `packages/runtime/src/pipeline/load.mjs`, `packages/runtime/src/pipeline/start.mjs`, `packages/runtime/src/pipeline/page/page.js`, `packages/runtime/src/pipeline/page/text.js`, `README.md`, `packages/create-agent/template-project/README.md`, `packages/cli/src/guide/new-pipeline.md`
- Test: `packages/runtime/test/pipeline-load.test.mjs`, `packages/runtime/test/pipeline-http.test.mjs`, `packages/runtime/test/pipeline-page.test.mjs`, `packages/cli/test/guide.test.mjs`

**Interfaces:**
- Consumes: `createPipelineRunner({ ..., maxActive })` and `StepRun.inLine` from Task 1.
- Produces: `project.config.maxActive: number`.

- [ ] **Step 1: Write failing tests:** `maxActive` defaults to 3 and is read from `pipeotter.config.mjs`; `0`, `21`, `2.5` and `"3"` each give the problem `pipeotter.config.mjs: maxActive must be a whole number from 1 to 20`; in a started project with `maxActive: 3`, three runs of one pipeline whose first step has the same agent all have a step at work with `inLine` not true; an agent with `runs: { concurrency: 1 }` in its own `agent.config.mjs` still does one step at a time; a step with `inLine` shows **In line** on the page, not **Running**.
- [ ] **Step 2: See them fail.**
- [ ] **Step 3: Implement.** `startAgent` in `start.mjs` passes the limit, also for agents added while the project runs. Find out from the agent's own config file, before defaults are merged in, whether it sets `runs.concurrency`. On the page, `stepStatus` gives `queued` for a running step with `inLine`, everywhere a status is shown, including the dock and the news for screen readers. The texts for a queued run become `Starts when another run finishes or waits for you.`
- [ ] **Step 4: Docs.** README: a short part on several runs at once, `maxActive`, and that money is then spent faster. The new-project README: one sentence. The guide: one line that the same pipeline can run several times at once, so a tool that writes outside its step's folder must pick a name no other run uses, and must create it in a way that fails or picks another when it exists. Remove statements that are no longer true.
- [ ] **Step 5: Run every test in the repository except `*.live.test.mjs`, in parallel parts. Commit** as `feat(runtime): let a project choose how many runs work at once`.
