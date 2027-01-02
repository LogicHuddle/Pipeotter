# `pipeotter new pipeline` with Claude: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `pipeotter new pipeline` opens Claude Code in the project, where it discusses a new pipeline with the person and builds it.

**Architecture:** The CLI starts the installed `claude` as an interactive child process, with a guide file from the `pipeotter` package added to its system prompt. When Claude closes, the CLI checks the project and reports the new pipelines.

**Tech Stack:** Node 22.13+, ES modules with JSDoc types, commander, `node:test`. No new dependencies.

**Spec:** `docs/superpowers/specs/2027-01-02-create-pipeline-with-claude-design.md`, Part 1 only.

## Global Constraints

- Claude starts as a normal interactive session with the person's own login, settings and approvals. Never pass a permission mode, allowed tools or a model.
- The guide is added to Claude Code's own system prompt, not put in its place.
- Creating a pipeline never starts a pipeline run.
- Errors for the person are one plain line on stderr, with no stack trace.
- User-facing text is plain, simple English. Never name upstream or reference projects in code, docs or commits.
- Tests never call the real `claude` or spend money.
- Run independent test files at the same time, in one tool call. Every test still has to run.

## Review Focus

1. The project path has spaces: Claude starts in the right folder and gets the right guide path. (Task 2)
2. Claude closes with a half-written pipeline: the problems are printed and the exit code is 1. (Task 2)
3. The person closes Claude without making anything: it says so, and is not an error. (Task 2)
4. The chosen name is taken by a `.yml` file: it is refused before Claude starts. (Task 2)
5. Ctrl+C while Claude is open: the CLI stays until Claude closes, and still checks the project. (Task 2)

---

### Task 1: The guide

**Files:**
- Create: `packages/cli/src/guide/new-pipeline.md`
- Test: `packages/cli/test/guide.test.mjs`

**Interfaces:**
- Produces: `packages/cli/src/guide/new-pipeline.md`, system prompt text for Claude. Complete example files are fenced blocks whose info string is `<language> file=<path in project>`, such as ```` ```yaml file=pipelines/daily-brief.yaml ````. Partial snippets have no `file=`.

The guide has these sections, and says the following. The wording is the implementer's.

1. **Your job:** help the person create one pipeline in the Pipeotter project in the current folder, through a conversation. What a pipeline, step and agent are, in two or three sentences.
2. **How to work**, as numbered rules:
   1. Read the existing `agents/` and `pipelines/` first. Reuse an agent when it fits.
   2. Ask one question at a time: what goes in, what comes out, what happens between. Use plain words.
   3. Show the steps as a short list and wait for a yes before writing any file.
   4. Use `ask` when a step only thinks and writes, `check` where a mistake would matter, and `approve` before anything is published or sent. Add a skill, tool or workflow only when a step must reach a website, a file or another program. For reading the web, `web: true` in `AGENT.md` is enough.
   5. A tool that posts, sends, pays or deletes has `reversible: false`, so a run asks for sign-off.
   6. Never ask for a password or key in the chat, and never write one in a file. Name the environment variable to set before starting Pipeotter.
   7. Write new agents first and the pipeline file last. Ask before changing an existing agent, because other pipelines may use it.
   8. Before writing code (a tool, a workflow or `agent.config.mjs`), say that an open `pipeotter dev` restarts for it, and that a step working at that moment is paid for again.
   9. Run `npx pipeotter validate` and fix what it reports.
   10. Finish by saying what was made, that it is on the page of `npx pipeotter dev`, and that **Run** uses their Claude account. Never use `pipeotter run`, `start` or `dev` yourself. Tell them to close Claude with `/exit`.
   11. Never touch `data/`, which holds their runs.
3. **The pipeline file:** every key that `packages/runtime/src/pipeline/load.mjs` accepts, including `check`, `approve`, `back_to`, `tries`, `beside`, `may_ask`, `files`, `stage`, `icon` and `summary`, with the rules the loader enforces: quotes around `{{ }}`, name equal to the file name, small letters, digits and `-`, references only to earlier steps.
4. **Agents, skills, tools, workflows:** where each file goes and one complete example of each. Say that a skill or workflow sees only the tools it lists, and that schedules are not allowed in a project.

Take every fact from `load.mjs`, `packages/runtime/src/define.mjs`, `packages/runtime/src/loader/` and the README section "The pipeline file". Keep the guide under 250 lines.

- [ ] **Step 1: Write the failing tests** in `packages/cli/test/guide.test.mjs`

```js
test('the examples in the guide are a valid project', async () => {
  // Write every `file=` block into a temp folder with a package.json and a link to the
  // repo's node_modules, as `project()` in project.test.mjs does. Then:
  const project = await loadProject(dir); // from '@pipeotter/runtime/internal'
  assert.deepEqual(project.problems, []);
  assert.deepEqual(project.warnings, []);
});

test('the guide shows each kind of step and file', () => {
  // From the loaded project:
  assert.deepEqual([...kinds].sort(), ['approve', 'ask', 'check', 'skill', 'workflow']);
  assert.ok(tools > 0 && skills > 0 && workflows > 0);
});

test('the guide names every key of a step', () => {
  // `STEP_KEYS` from load.mjs is not exported: export it, and add it to internal.mjs.
  for (const key of STEP_KEYS) assert.ok(guide.includes(`\`${key}\``), key);
});
```

- [ ] **Step 2: Run and see them fail**

Run: `node --test packages/cli/test/guide.test.mjs`
Expected: FAIL, the guide does not exist.

- [ ] **Step 3: Write the guide** and export `STEP_KEYS`.

- [ ] **Step 4: Run again**

Run, at the same time: `node --test packages/cli/test/guide.test.mjs` and `node --test packages/runtime/test/pipeline-load.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit** as `feat(cli): guide for creating a pipeline with Claude`.

### Task 2: The command

**Files:**
- Create: `packages/cli/src/commands/new-pipeline.mjs`
- Modify: `packages/cli/src/commands/new.mjs`, `packages/cli/src/index.mjs`
- Modify: `README.md`, `packages/create-agent/template-project/README.md`
- Test: `packages/cli/test/new-pipeline.test.mjs` (new), `packages/cli/test/project.test.mjs`

**Interfaces:**
- Consumes: `packages/cli/src/guide/new-pipeline.md` from Task 1; `validateCommand(dir)` from `validate.mjs`.
- Produces: `newPipelineWithClaude({ dir: string, name?: string }): Promise<number>`, the exit code. `newCommand({ dir, kind, name, blank })` calls it for a pipeline without `blank`.

**Behaviour:**

| Typed | Result |
|---|---|
| `new pipeline` | Opens Claude |
| `new pipeline shorts` | Opens Claude with the name chosen |
| `new pipeline shorts --blank` | Writes the example file, exactly as `new pipeline shorts` does today |
| `new pipeline --blank` | `give the pipeline a name: pipeotter new pipeline <name> --blank`, exit 1 |
| `new agent` (or any other kind) without a name | Usage error, exit 2, as today |
| `--blank` with another kind | `--blank goes only with pipeline`, exit 1 |

Checks before Claude starts, in this order, each exit 1:
1. Not a project: `not a pipeline project`
2. Bad name: the existing message about the name.
3. Name taken, as `.yaml` or `.yml`: the existing `pipelines/shorts.yaml already exists`. Share this check with the blank path instead of copying it.
4. `process.stdin` or `process.stdout` is not a terminal: `creating a pipeline with Claude needs a terminal. For an example file to edit: pipeotter new pipeline <name> --blank`

Starting Claude: `spawn('claude', ['--append-system-prompt-file', guidePath, prompt], { cwd: dir, stdio: 'inherit' })`, without a shell. The prompt is `Help me create a new pipeline.`, or `Help me create a new pipeline called "shorts".` If it is not found (`ENOENT`), print `Claude Code is not installed. Install it with: npm install -g @anthropic-ai/claude-code. For an example file to edit: pipeotter new pipeline <name> --blank` and exit 1.

While Claude is open, SIGINT does nothing in the CLI, because the terminal sends it to Claude too. SIGTERM is passed on to Claude. Remove both handlers afterwards.

After Claude closes, always: run `validateCommand(dir)`, which prints the result or the problems. If the project is valid, print either `New pipeline: shorts` (or `New pipelines: a, b`) and `To run it, open the page with: pipeotter dev`, or `No new pipeline was made.` Find new ones by comparing the file names in `pipelines/` before and after; don't load the project before Claude starts, since Node would keep its code in memory. The exit code is 1 when the project is not valid or Claude ended with an error or a signal, otherwise 0.

- [ ] **Step 1: Write the failing tests** in `packages/cli/test/new-pipeline.test.mjs`

Put a stand-in `claude`, an executable Node script, first on `PATH`. It saves its arguments and working folder to a file named by an environment variable, then does what that test needs. A `--import` preload makes stdin and stdout look like a terminal, as `TERMINAL` in `project.test.mjs` does. Skip this file on Windows.

```js
test('opens Claude in the project with the guide', ...)
  // project folder name has a space; cwd is the real project path
  // args deepEqual ['--append-system-prompt-file', guidePath, 'Help me create a new pipeline.']
  // and the guide path exists
test('passes on a chosen name', ...)          // last arg: 'Help me create a new pipeline called "shorts".'
test('says what was made', ...)               // stand-in writes pipelines/shorts.yaml; code 0
  // stdout ends 'New pipeline: shorts\nTo run it, open the page with: pipeotter dev\n'
test('says when nothing was made', ...)       // code 0, stdout includes 'No new pipeline was made.'
test('reports a half-written pipeline', ...)  // stand-in writes 'name: shorts'; code 1
  // stdout includes 'pipelines/shorts.yaml: needs at least one step', and no 'New pipeline:'
test('a Claude that fails is an error', ...)  // stand-in exits 3; code 1
test('refuses a taken name before Claude starts', ...) // for .yaml and .yml; stand-in not called
test('needs a terminal', ...)                 // no preload; exact line, code 1, stand-in not called
test('says how to install Claude', ...)       // PATH without claude; exact line, code 1
test('stays open at Ctrl+C until Claude closes', ...) // SIGINT to the CLI alone; the stand-in then
  // writes a pipeline and exits; code 0 and 'New pipeline: shorts'
test('only works in a project', ...)          // 'not a pipeline project', code 1
test('--blank needs a name, and a pipeline', ...) // both lines from the table, code 1
test('other kinds still need a name', ...)    // new agent: code 2
```

In `project.test.mjs`, add `--blank` to the existing tests that write an example pipeline. Keep their assertions.

- [ ] **Step 2: Run and see them fail**

Run: `node --test packages/cli/test/new-pipeline.test.mjs`
Expected: FAIL.

- [ ] **Step 3: Implement** the command and its options. Make `name` optional in commander, and give other kinds without one the usage error themselves.

- [ ] **Step 4: Update both READMEs.** In "Make a new pipeline", say that `npx pipeotter new pipeline` in a second terminal opens Claude to discuss and build one, that it can also write tools, that it uses their Claude account, and that `dev` restarts when code is added. Where `new pipeline my-pipeline` makes an example file, add `--blank`.

- [ ] **Step 5: Run all tests**, split into parts that run at the same time in one tool call: `node --test packages/cli/test/project.test.mjs`; the other CLI tests; the create-agent, brain, testing, example and root tests; the runtime tests.
Expected: PASS, apart from live tests, which are skipped.

- [ ] **Step 6: Commit** as `feat(cli): create a pipeline with Claude`.
