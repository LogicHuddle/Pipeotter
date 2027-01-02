# Linked-Agent Pipelines Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put several agents in one project, link them in a YAML pipeline, run it, and watch every step on a screen.

**Architecture:** A pipeline runner sits above the existing agents in one process. Each agent boots through `start({ listen: false })`; the runner submits one normal agent run per step, waits for it, and passes the output on. Pipeline runs live in their own SQLite file. A plain HTML page shows them over a small HTTP API and the existing pulse stream.

**Tech Stack:** Node ≥22 ESM with JSDoc types, `node:sqlite`, express 5, zod 4, `yaml` ^2.9.1 (the only new dependency), `node:test`.

**Spec:** `docs/superpowers/specs/2027-01-01-pipeotter-pipelines-design.md` (Part 2)

## Global Constraints

- Node ≥22, plain ESM JavaScript, no build step. No Docker, outside database or extra service to start.
- Pipelines are data (YAML), never code. References have no expressions.
- A step is exactly one of `ask`, `skill` + `task`, or `workflow` + `input`.
- Not in this version: editing on screen, branches, parallel steps, loops, conditions, nested pipelines, scheduled pipelines, logins.
- A pipeline never pre-approves anything. Gates, limits and sign-offs inside an agent do not change.
- Single-agent folders keep working exactly as today. Listens on `127.0.0.1` by default.
- Names match `/^[a-z][a-z0-9-]{0,63}$/` (agents, pipelines, step ids).
- No forbidden upstream names (`test/names.test.mjs`).
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.

## Review Focus

1. A step's output contains `{{input.x}}` or `{{steps.y.output}}` as text: it is passed on unchanged, never filled in (Task 1).
2. The program stops after a step's run id is saved but before the run is submitted: on restart the step runs once, not twice and not never (Task 3).
3. Retry is pressed twice quickly: one new run starts, and the second press gets a clear "not failed" answer (Task 3).
4. An agent or its folder is removed before Retry: the step fails with a message naming the agent, and the program keeps running (Task 3).
5. Another website open in the same browser posts to the local server: refused, because only JSON requests are accepted (Task 4).

## File Structure

```text
packages/runtime/src/pipeline/
  template.mjs     find and fill {{references}}
  load.mjs         read a project folder, report problems
  store.mjs        pipeline_runs table
  files.mjs        copy one step's files into the next
  runner.mjs       queue, steps, retry, sign-off, restart
  server.mjs       HTTP API and page
  start.mjs        boot agents, runner and server
  page.html        the screen
packages/runtime/test/pipeline-*.test.mjs
packages/create-agent/template-project/     the two-agent starter
```

---

### Task 1: Pipeline files, references and project loading

**Files:**
- Create: `packages/runtime/src/pipeline/template.mjs`, `packages/runtime/src/pipeline/load.mjs`
- Modify: `packages/runtime/package.json` (add `yaml`), `packages/runtime/src/internal.mjs` (export `loadProject`, `isProject`)
- Test: `packages/runtime/test/pipeline-template.test.mjs`, `packages/runtime/test/pipeline-load.test.mjs`

**Interfaces:**
- Consumes: `loadAgent(dir)`, `validateAgent(agent) → { ok, problems, warnings }`.
- Produces:
  - `findRefs(value: unknown): string[]` — reference paths in strings, arrays and objects, in order, such as `'steps.a.output'`.
  - `fill(value: unknown, scope: { input: object, steps: Record<string, { output: unknown }> }): unknown` — throws `Error('<ref> has no value')`.
  - `isProject(dir): Promise<boolean>` — true when `<dir>/pipelines` is a folder.
  - `loadProject(dir): Promise<Project>` where `Project = { dir, name, config: { host, port }, agents: Map<string, Agent>, pipelines: Map<string, Pipeline>, problems: string[], warnings: string[] }`.
  - `Pipeline = { name, description, input: Record<string, string>, steps: Step[], output: string }`
  - `Step = { id, agent, kind: 'ask' | 'skill' | 'workflow', name: string | null, input: unknown, files: string[] }`. `input` is the unfilled `ask` text, `task` text or workflow input object; `name` is the skill or workflow.

- [ ] **Step 1: Write the failing template tests**

```js
const scope = { input: { topic: 'tea' }, steps: { a: { output: { n: 2, tags: ['x'] } }, b: { output: 'see {{input.topic}}' } } };
assert.equal(fill('About {{input.topic}}', scope), 'About tea');
assert.equal(fill('{{ input.topic }}', scope), 'tea');
assert.deepEqual(fill('{{steps.a.output}}', scope), { n: 2, tags: ['x'] });      // keeps its type
assert.equal(fill('{{steps.a.output.n}}', scope), 2);
assert.equal(fill('N: {{steps.a.output}}', scope), 'N: {"n":2,"tags":["x"]}');
assert.equal(fill('Say {{steps.b.output}}', scope), 'Say see {{input.topic}}');  // Review Focus 1
assert.deepEqual(fill({ q: ['{{input.topic}}', 5] }, scope), { q: ['tea', 5] });
assert.throws(() => fill('{{steps.a.output.nope}}', scope), /steps\.a\.output\.nope has no value/);
assert.throws(() => fill('{{input.constructor}}', scope), /input\.constructor has no value/); // own properties only
assert.deepEqual(findRefs({ a: '{{input.x}} {{steps.b.output}}' }), ['input.x', 'steps.b.output']);
```

- [ ] **Step 2: Run** `node --test packages/runtime/test/pipeline-template.test.mjs`. Expected: FAIL, module not found.
- [ ] **Step 3: Implement `template.mjs`.** Match with `/\{\{\s*([^{}]*?)\s*\}\}/g` in a single pass, so inserted text is never scanned again.
- [ ] **Step 4: Run the same command.** Expected: PASS.
- [ ] **Step 5: Write the failing loader tests.** Each writes a temporary project with `agents/researcher/AGENT.md`, `agents/writer/AGENT.md` and one pipeline, then checks:
  - The spec's `reel-script` example loads with no problems: steps `research` and `script`, both `ask`, and `project.agents.size === 2`.
  - Without `output`, it defaults to `{{steps.<last id>.output}}`.
  - `pipelines/x.yml` loads as well as `.yaml`.
  - Each mistake gives one problem containing both the file name and this text:

| Mistake | Text |
|---|---|
| broken YAML | `reel-script.yaml:` |
| `name` differs from the file name | `name must be "reel-script"` |
| no steps | `needs at least one step` |
| repeated id | `step id "research" is used twice` |
| `agent: nobody` | `unknown agent "nobody"` |
| `skill: nope` / `workflow: nope` | `agent "writer" has no skill "nope"` / `agent "writer" has no workflow "nope"` |
| both `ask` and `skill`, or neither | `use exactly one of ask, skill or workflow` |
| `skill` without `task` | `skill needs a task` |
| unknown key `aks:` | `unknown key "aks"` |
| reference to a later or missing step | `"steps.later.output" is not an earlier step` |
| `{{input.nope}}` | `"input.nope" is not in input` |
| `{{topic}}` | `"topic" must start with input. or steps.` |
| `files: [later]` | `files: "later" is not an earlier step` |

  - A broken agent's problems appear with the prefix `agents/writer: `.

- [ ] **Step 6: Run** `node --test packages/runtime/test/pipeline-load.test.mjs`. Expected: FAIL.
- [ ] **Step 7: Implement `load.mjs`.** `name` comes from `package.json`, else the folder name. `config` is the default export of optional `pipeotter.config.mjs` over `{ host: '127.0.0.1', port: 3000 }`; `PIPEOTTER_HOST` overrides `host`. An agent's key is its folder name. Load problems never throw; they are collected.
- [ ] **Step 8: Run both test files.** Expected: PASS. Then commit: `feat(runtime): load pipeline projects`.

### Task 2: Small additions to the agent runtime

**Files:**
- Modify: `packages/runtime/src/store/runs.mjs`, `packages/runtime/src/http/server.mjs` (source error text), `packages/runtime/src/start.mjs`
- Test: `packages/runtime/test/runs.test.mjs`, `packages/runtime/test/start.test.mjs` (or the existing file that covers `start`)

**Interfaces:**
- Produces:
  - `runs.submit({ ..., id?: string })` — uses `id` when given (must be a UUID, else `TypeError('invalid id')`); `source` also accepts `'pipeline'`.
  - `start()` also returns `events: EventLog` and `benchRoot: string`.
  - `resolveDrivers(drivers, env)` is exported from `start.mjs`.

- [ ] **Step 1: Write failing tests:** `submit` with a chosen UUID returns it and `get(id)` finds it; `id: '../x'` throws; source `'pipeline'` is stored and appears under `list({ source: 'jobs' })`; without `id` a random one is still made; `start({ listen: false })` returns `events.list` as a function and an absolute `benchRoot`.
- [ ] **Step 2: Run them.** Expected: FAIL.
- [ ] **Step 3: Implement.** No database migration is needed: `source` is free text.
- [ ] **Step 4: Run** `node --test "packages/runtime/test/*.test.mjs"`. Expected: PASS, including every existing test. Commit: `feat(runtime): caller-chosen run ids and the pipeline source`.

### Task 3: Pipeline store and runner

**Files:**
- Create: `packages/runtime/src/pipeline/store.mjs`, `packages/runtime/src/pipeline/files.mjs`, `packages/runtime/src/pipeline/runner.mjs`
- Test: `packages/runtime/test/pipeline-files.test.mjs`, `packages/runtime/test/pipeline-runner.test.mjs`

**Interfaces:**
- Consumes: `fill` (Task 1); `runs`, `events`, `benchRoot` from `start()` (Task 2); `listFiles(dir)`.
- Produces:
  - `openPipelineStore(dbPath)` → `{ insert(run), save(run), get(id), list(limit), unfinished(), close() }`. One table, `pipeline_runs(id, seq, pipeline, definition, input, status, steps, output, error, created_at, updated_at)`; objects are stored as JSON; WAL mode.
  - `copyStepFiles(sources: Array<{ id: string, dir: string }>, destDir: string): Promise<void>` — throws `Error('two steps have a file named "<path>"')`.
  - `createPipelineRunner({ agents, store })` → `{ submit(pipeline, input): { id }, get(id), list(limit), retry(id), answer(id, value), on(type, fn), resume(), stop() }`, where `agents: Map<string, { runs, events, benchRoot }>`.
  - `PipelineRun = { id, pipeline, definition, input, status, steps: StepRun[], output, error, usage, createdAt, updatedAt }`, with status `queued | running | waiting | done | failed`.
  - `StepRun = { id, agent, kind, name, status, runId, attempts: string[], input, output, error, waiting, usage, startedAt, finishedAt }`, with status `pending | running | waiting | done | failed`.
  - Events: `'update'` with the `PipelineRun`; `'event'` with `{ runId, stepId, event }`.
  - Errors carrying a `code`: `invalid_input`, `not_failed`, `not_waiting`, `unknown_run`.

- [ ] **Step 1: Write failing file tests:** copies nested files; skips symbolic links; the same path from two sources throws and names the file; running it twice into the same folder gives the same result (it empties the destination first).
- [ ] **Step 2: Implement `files.mjs`** using `listFiles`, then run the tests. Expected: PASS.
- [ ] **Step 3: Write failing runner tests,** using real agents from `start({ listen: false, drivers: [mockBrain(...)] })`:
  - Two `ask` steps: the second prompt contains the first answer; status `done`; `output` is the second answer; `usage.costUsd` is the sum of both.
  - Input: a missing, blank or undeclared key throws `invalid_input`, and no run is created.
  - The first step fails: the pipeline is `failed`, the second step stays `pending`, and the error names the step.
  - An agent limit (`caps.maxCostUsd: 0.0001`) gives `failed` with an error code starting `caps:`.
  - `retry` after the second step failed: the first step is not run again (count the brain calls), `attempts` has two ids, and total cost includes the failed attempt.
  - `retry` twice in a row: the second throws `not_failed` (Review Focus 3).
  - `retry` when the agent is no longer in `agents`: the run ends `failed` with `unknown agent "writer"` (Review Focus 4).
  - A workflow step with an irreversible tool: status `waiting`; `answer(id, 'signed')` finishes it; `answer` again throws `not_waiting`.
  - Two submits: the second stays `queued` until the first ends. A waiting run keeps its place.
  - Restart while step 2 is running: a new runner and new agents on the same folders finish it, and step 1 is not run again.
  - Restart when the step's `runId` is saved but the agent has no such run: it is submitted once with that id (Review Focus 2).
  - `files: [make]`: the second step's folder holds the first step's file before its workflow starts.
- [ ] **Step 4: Run** `node --test packages/runtime/test/pipeline-runner.test.mjs`. Expected: FAIL.
- [ ] **Step 5: Implement `store.mjs` and `runner.mjs`.** For each unfinished step, in this order:
  1. If it has no `runId`: fill the input, choose a UUID, and save the step as `running`.
  2. If `agent.runs.get(runId)` is null: copy files into `<benchRoot>/jobs/<runId>`, then `submit` with that `id` and source `'pipeline'`. `ask` uses kind `'chat'` with `{ text }`, `skill` uses `{ text }`, and `workflow` passes its input object.
  3. Listen for that run's updates first, then check `get(runId)` once, so an early finish is never missed.
  4. For `ask` and `skill` the output is `output.answer`; for `workflow` it is the whole output. An agent status of `paused` counts as failed.

  Retry clears the failed step's `runId`, `input`, `output` and `error`, and adds the old id to `attempts`. It uses the saved `definition`. After `stop()`, updates are ignored.
- [ ] **Step 6: Run both test files.** Expected: PASS. Commit: `feat(runtime): run pipelines step by step`.

### Task 4: Project startup and HTTP API

**Files:**
- Create: `packages/runtime/src/pipeline/start.mjs`, `packages/runtime/src/pipeline/server.mjs`, `packages/runtime/src/pipeline/page.html` (a heading only, until Task 5)
- Modify: `packages/runtime/src/index.mjs` (export `startProject`)
- Test: `packages/runtime/test/pipeline-http.test.mjs`

**Interfaces:**
- Consumes: Tasks 1–3, `createPulse`, `resolveDrivers`.
- Produces: `startProject({ dir, config?, drivers?, listen?, env? })` → `{ url, app, project, runner, stop }`. Throws `AgentInvalid` when the project has problems.

| Route | Result |
|---|---|
| `GET /` | the page |
| `GET /api/project` | `{ name, agents: string[], pipelines: [{ name, description, input, steps: [{ id, agent, kind, name }] }] }` |
| `POST /api/pipelines/:name/runs` `{ input }` | 202 `{ runId }`; 400 `invalid_input`; 404 `unknown_pipeline` |
| `GET /api/pipeline-runs?limit=` | newest first, default 50 |
| `GET /api/pipeline-runs/:id` | the run; 404 `unknown_run` |
| `POST /api/pipeline-runs/:id/retry` | 202; 409 `not_failed` |
| `POST /api/pipeline-runs/:id/signoff` `{ decision, questionId }` | 200; `decision` is `signed` or `denied`, `questionId` is the `waiting.id` of the question shown; 400 `invalid_body`; 409 `not_waiting` or `stale_question` |
| `POST /api/pipeline-runs/:id/answer` `{ value, questionId }` | 200; `questionId` as above; 400 `invalid_body`; 409 `not_waiting` or `stale_question` |
| `GET /api/pipeline-runs/:id/steps/:step/events` | `{ events }` |
| `GET /api/pipeline-runs/:id/steps/:step/files` | `{ files: [{ path, size }] }` |
| `GET /api/pipeline-runs/:id/steps/:step/file?path=` | the file |
| `GET /api/pulse?runId=` | live `{ type: 'pipeline', runId, run }` and `{ type: 'step', runId, stepId, event }` |

- [ ] **Step 1: Write failing tests:** every route above, plus:
  - Any POST whose content type is not JSON gets 415 `json_only`, including `retry` with no body (Review Focus 5).
  - `signoff` on a run waiting for an `input` answer gets 409, and `answer` on a sign-off gets 409.
  - File route: `../../AGENT.md`, an absolute path and a symbolic link get 404. An `.mp4` with `Range: bytes=0-3` gets 206 and 4 bytes, shown inline. `.html` and `.svg` are sent with `Content-Disposition: attachment`. All have `X-Content-Type-Options: nosniff`.
  - Each agent's history is in `<project>/data/agents/<name>/`, and pipeline history in `<project>/data/pipeotter.db`. Nothing is written inside `agents/`.
  - If the port is taken, `startProject` rejects and every agent that had started is stopped.
- [ ] **Step 2: Run** `node --test packages/runtime/test/pipeline-http.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
  - Resolve drivers once and share them with every agent.
  - Pass **both** `benchDir` and `storePath` to each `start()`: an agent's loaded config already contains a `storePath`, so `benchDir` alone would leave the database inside the agent folder.
  - Serve a file only when its path is in `listFiles(dir)`. Show inline only png, jpg, jpeg, gif, webp, mp4, webm, mp3, wav and m4a.
- [ ] **Step 4: Run the tests.** Expected: PASS. Commit: `feat(runtime): serve a pipeline project`.

### Task 5: The screen

**Files:**
- Modify: `packages/runtime/src/pipeline/page.html`
- Test: `packages/runtime/test/pipeline-page.test.mjs`

**Interfaces:** Consumes the Task 4 routes only.

Layout follows the sketch in the spec: pipelines and recent runs on the left; on the right the input form, the row of steps, the selected step and the result. Reuse the colours and fonts from `chat/index.html`.

- [ ] **Step 1: Write the failing test:** the page contains elements with ids `pipelines`, `runs`, `inputs`, `run`, `steps`, `step`, `result`; its script never uses `innerHTML`, `insertAdjacentHTML` or `document.write`; and it parses (`new vm.Script(source)`).
- [ ] **Step 2: Build the page** with these behaviours:
  - One text box per input, labelled with its description. Run is disabled until all are filled.
  - Steps show name, agent and status, with words as well as colour. The running step is selected automatically until the person picks one.
  - The selected step shows input, output, activity, time, cost, error and files, with previews for images, audio and video.
  - Sign-off shows the tool and its arguments with **Sign off** and **Deny**. A question shows a text box; if the suggested answer is an object, the box holds JSON and is checked before sending.
  - **Retry from this step** appears on a failed step.
  - The result shows text as text and objects as formatted JSON. The header shows total time and cost.
  - After the live connection drops and returns, the page reloads the run. The run id is in the address (`#run=<id>`), so a refresh returns to it.
  - With no pipelines: "No pipelines yet. Create one with: pipeotter new pipeline my-pipeline".
  - Works at 400 px wide and with the keyboard only.
- [ ] **Step 3: Run the test.** Expected: PASS.
- [ ] **Step 4: Check it in a browser** with mock-brain projects: a finished run, a failed run then retry, a sign-off, an MP4 file, a refresh mid-run, and 400 px width. Expected: no console errors. Commit: `feat(runtime): pipeline screen`.

### Task 6: Commands

**Files:**
- Modify: `packages/cli/src/index.mjs` and `packages/cli/src/commands/{start,dev,run,validate,new,doctor,runs,trial}.mjs`
- Create: `packages/cli/src/templates/AGENT.md.tpl`, `packages/cli/src/templates/pipeline.yaml.tpl`
- Test: `packages/cli/test/project.test.mjs`

**Interfaces:** Consumes `isProject`, `loadProject`, `startProject`. Each command checks `isProject(dir)` first; otherwise it behaves as today.

- [ ] **Step 1: Write failing tests** (with `PIPEOTTER_MOCK_BRAIN`):
  - `validate` in a project exits 0 with `✓ my-project is valid (2 agents, 1 pipelines)`, and exits 1 listing problems.
  - `run reel-script --input in.json` prints the output as one JSON line and exits 0; a failed step exits 1; an unknown pipeline exits 1 and lists the available ones. Sign-off follows today's rules: `--yes` signs, and no terminal means denied.
  - `new agent editor` and `new pipeline shorts` create files that pass `validate`. Outside a project they exit 1 with `not a pipeline project`.
  - `new tool x` in a project root exits 1 with `run this inside agents/<name>`; `runs` and `trial` do the same.
  - `doctor` in a project checks the project instead of a single agent.
  - `start` prints `Pipeotter project "my-project" listening on <url>`.
- [ ] **Step 2: Run** `node --test packages/cli/test/project.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.** In a project, `dev` watches `agents`, `pipelines` and `pipeotter.config.mjs` when it exists; never `data`.
- [ ] **Step 4: Run** `node --test "packages/cli/test/*.test.mjs"`. Expected: PASS. Commit: `feat(cli): pipeline project commands`.

### Task 7: Starter project, docs and a real run

**Files:**
- Create: `packages/create-agent/template-project/` with `package.json`, `gitignore` (ignores `node_modules/`, `data/`, `.env`), `README.md`, `agents/researcher/AGENT.md`, `agents/writer/AGENT.md`, `pipelines/reel-script.yaml`
- Modify: `packages/create-agent/bin/create.mjs`, `packages/create-agent/package.json` (`files`), `scripts/local-agent.mjs`, `scripts/ci-scaffold-check.sh`, `.github/workflows/test.yml`, `README.md`, `SAFETY.md`
- Test: `packages/create-agent/test/create.test.mjs`, `test/release.test.mjs`

**Interfaces:** `create-pipeotter <name>` makes a project; `create-pipeotter <name> --agent` makes a single agent, as today. An unknown option exits 1. `local-agent.mjs create` passes `--agent` through.

- [ ] **Step 1: Write failing tests:** the default creates a project that `loadProject` accepts with no problems, whose pipeline equals the spec's `reel-script` example; `--agent` gives today's result (existing tests pass with the flag added); versions are filled in; the packed package contains `template-project`.
- [ ] **Step 2: Implement,** and make the scaffold check and the packed-install check cover both forms.
- [ ] **Step 3: Update the docs.** README: pipelines first, single agents second, the pipeline file format, and how to use it before npm has it. SAFETY: one agent's output becomes another agent's input, so text from the web can try to steer later steps; gates still apply; limits are per step; the page has no login.
- [ ] **Step 4: Run** `npm test`, `bash scripts/ci-scaffold-check.sh`, and `node scripts/local-agent.mjs create` for both forms. Expected: all pass. Commit: `feat(create): start with a two-agent pipeline`.
- [ ] **Step 5: One live run** of `reel-script` with the real Claude login, started by hand after the owner agrees to the cost. Record the time and cost in the PR.
- [ ] **Step 6: Open the PR** to `main`.
