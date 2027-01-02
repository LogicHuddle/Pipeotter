# Schedules, and runs without approval: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A pipeline can start by itself at set times and finish without waiting for a person.

**Architecture:** The pipeline file gets `allow` and `schedule`. Each agent's sign-off asks the project whether the pipeline run behind an agent run allows the tool. A project clock, built on croner, submits runs to the pipeline runner.

**Tech Stack:** Node 22.13+, ES modules with JSDoc types, `node:test`, croner (already a dependency), node:sqlite. No new dependencies.

**Spec:** `docs/superpowers/specs/2027-01-02-schedules-design.md`

## Global Constraints

- `allow` covers only the tools it names, only in runs of that pipeline, as its file was when the run started. Every other tool that would ask still asks. There is no `all`.
- Lockdown and a `deny` policy always win over `allow`.
- Nothing from outside (HTTP, CLI, MCP, the text of an agent) can add to `allow` for a run.
- Schedules run only in `pipeotter dev` and `pipeotter start`. Missed times are not made up.
- A time is skipped while the last scheduled run of that pipeline is unfinished.
- An older database opens without loss, and the database version stays 2: a new column or table is added if it is missing, and runs without it read as started by a person.
- Agents in a project still cannot have schedules of their own.
- User-facing text is plain, simple English. Never name upstream or reference projects in code, docs or commits.
- Tests never call the real `claude`, never spend money and never wait for a real clock time: pass a fake `Cron`, as `packages/runtime/test/clock.test.mjs` does.
- Run independent test files at the same time, in one tool call. Every test still has to run.

## Review Focus

1. Pipeotter restarts while an allowed tool is about to run: the agent run goes on without asking. Agents take up their runs before the pipeline runner exists. (Task 1)
2. The file's `allow` is made smaller while a run works: that run keeps its list, the next one has the new list. (Task 1)
3. A pipeline is edited, broken, renamed or deleted while its schedule is on: no run of an old version starts, and no time fires twice. (Task 2)
4. Two times of one pipeline fall in the same minute, or the last scheduled run waits for an answer: one run, and the page says what was skipped. (Task 2)
5. A schedule with a time zone, over a change of summer time: the page shows the local time of the next run, and the run starts then. (Task 2)

---

### Task 1: `allow`

**Files:**
- Modify: `packages/runtime/src/pipeline/load.mjs`, `packages/runtime/src/pipeline/start.mjs`, `packages/runtime/src/pipeline/runner.mjs`, `packages/runtime/src/core/execute.mjs`, `packages/runtime/src/start.mjs`, `packages/runtime/src/loader/validate.mjs` (to share its helpers), `packages/runtime/src/pipeline/page/text.js` (only if the words for an allowed tool need it), `SAFETY.md`
- Test: `packages/runtime/test/pipeline-{load,runner,http}.test.mjs`, `packages/runtime/test/execute.test.mjs`

**Interfaces:**
- Produces: `Pipeline.allow: string[]` (empty when left out), part of the saved definition of a run.
- Produces: an option of `start()` for one agent, `allowed?: (runId: string) => string[]`, asked when a tool of a run with `source: 'pipeline'` needs a sign-off. The project gives one that finds the unfinished pipeline run whose current step has that agent run.

- [ ] **Step 1: Failing tests, load:** `allow must be a list of tool names`; `allow: no step can use the tool "<name>"`; `allow: the tool "<name>" never asks`; a warning when an allowed tool runs commands, in the words of the agent's own warning; a name that several agents have counts for the agents that steps use.
- [ ] **Step 2: Failing tests, behaviour:** an allowed tool runs without waiting, from a workflow and from a skill, and records `signoff` with `preapproved: true`; a tool that is not listed still waits; `deny` and lockdown win; a chat or API run of the same agent still waits; restart as in Review Focus 1; Review Focus 2; a step that runs again after a retry or a send-back is allowed too.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: `SAFETY.md` rule 9** as in the spec, with the names of the new tests. Correct every other sentence in the repository's docs that says a pipeline always asks.
- [ ] **Step 5: All runtime tests pass. Commit** as `feat(runtime): let a pipeline use named tools without asking`.

### Task 2: `schedule` in the runtime

**Files:**
- Create: `packages/runtime/src/pipeline/clock.mjs`, `packages/runtime/test/pipeline-clock.test.mjs`
- Modify: `packages/runtime/src/pipeline/{load,start,store,runner,live,server}.mjs`, `packages/cli/src/commands/run.mjs` (only if it would start the clock)
- Test: `packages/runtime/test/pipeline-{load,store,http,live}.test.mjs`

**Interfaces:**
- Produces: `Pipeline.schedule: Array<{ cron: string, timezone?: string, input: Record<string, string> }>`, empty when left out.
- Produces: `PipelineRun.startedBy: 'person' | 'schedule'`; `runner.submit(pipeline, input, { startedBy })`, default `'person'`.
- Produces: `createProjectClock({ project, runner, store, onChange, log, Cron })` with `update()` after the files changed, `state(name): { next: string | null, paused: boolean, skipped: { at: string, reason: string } | null }`, `pause(name)`, `resume(name)`, `stop()`.
- Produces: each pipeline in the project answer has `schedule: null | { next, paused, skipped }`. `POST /api/pipelines/:name/schedule` with `{ paused: boolean }` behind the same guards as the other changes.

- [ ] **Step 1: Failing tests, load:** each wrong shape gives one plain problem: not a list, unknown key, `cron` missing or not five fields or invalid, unknown `timezone`, an input that is missing, blank or not declared. Warnings as in the spec when a scheduled pipeline will wait for a person; none for a tool in `allow`.
- [ ] **Step 2: Failing tests, clock:** a time starts one run with its input and `startedBy: 'schedule'`; Review Focus 3 and 4; paused over a restart; a full line or a failing save is logged and the next time works; `stop()` ends all timers; `pipeotter run` starts none.
- [ ] **Step 3: Implement.** The clock starts after `runner.resume()`. A renamed pipeline takes its pause along if the rename was made on the page.
- [ ] **Step 4: All runtime and cli tests pass. Commit** as `feat(runtime): start pipelines on a schedule`.

### Task 3: The page, the guide and the docs

**Files:**
- Modify: `packages/runtime/src/pipeline/page/{page,text}.js`, `index.html`, `page.css`, `packages/runtime/src/pipeline/draft.mjs`, `packages/cli/src/guide/new-pipeline.md`, `README.md`, `packages/create-agent/template-project/README.md`
- Test: `packages/runtime/test/pipeline-{page,draft,edit-text}.test.mjs`, `packages/cli/test/guide.test.mjs`

**Interfaces:**
- Consumes: the answers of Task 2.

- [ ] **Step 1: Failing tests** for the words: next run today, tomorrow, this week and later; paused; skipped with its reason; a run started by a schedule. Edits on the page keep `allow`, `schedule` and their comments in the file. Renaming or removing an input on the page that a schedule fills gives a plain answer instead of a broken file, or changes the schedule too.
- [ ] **Step 2: Implement** as in the spec, "On the page". Good at 390 px, with the keyboard and for screen readers.
- [ ] **Step 3: Guide:** `allow` and `schedule` with a valid example, the spec's rules on `approve` and `allow`, and that a schedule needs Pipeotter open and the computer awake. Under 250 lines: shorten other parts without losing a rule. Drafts on the page do not add an `approve` step unless the job asks for one.
- [ ] **Step 4: README** parts on schedules and on `allow`, with what it means to let a tool run without asking.
- [ ] **Step 5: Run every test in the repository except `*.live.test.mjs`, in parallel parts. Commit** as `feat(runtime): show and pause schedules on the page`.
