# Pipeotter v1 Implementation Plan

> **For the implementing agent (any model):** You have not seen the
> conversation that produced this plan. Everything you need is in this file,
> its three appendices, and the design spec. Work task by task, in order.
> Each task: write the tests first, run them and see them fail, implement,
> run them and see them pass, commit. Do not skip ahead; later tasks depend
> on the exact names and shapes defined earlier. When this plan and the spec
> disagree, this plan wins (it is newer). When something is genuinely
> unspecified, choose the simplest option that passes the tests, and note it
> in the commit message.

**Goal:** Build the Pipeotter v1 packages: a runtime that turns an agent folder (`AGENT.md`, tools, skills, workflows) into a running, safe agent with a maker/checker loop, live progress, chat, HTTP API, MCP endpoint and a CLI.

**Architecture:** npm-workspaces monorepo. `pipeotter-runtime` loads and validates an agent folder, routes each request (triage) to a skill (run by Pipeotter's own plan-and-act or freeform loop) or a workflow (deterministic code), executes every action through gates, compacts context each turn, streams progress events, and persists runs/journal/recall in SQLite. The AI is only a "brain": it returns structured text and never acts by itself. v1 ships one brain driver, `pipeotter-brain-claude-code`, which spawns the `claude -p` CLI.

**Tech Stack:** Node.js ≥ 22 (ESM `.mjs`, `node:test`, `node:sqlite`), `zod` v4, `gray-matter`, `express` v5, `croner`, `@modelcontextprotocol/sdk`, `commander`; the `claude` CLI (spawned; no Agent SDK); Playwright only in the Docker base image.

**Read before starting:**
- Spec: `docs/superpowers/specs/2026-12-08-pipeotter-design.md`
- Appendix A — `claude -p` facts (flags, stream format, hook): `docs/superpowers/plans/pipeotter-v1-appendix-a-claude-cli.md`
- Appendix B — prompts and reply schemas (exact text): `docs/superpowers/plans/pipeotter-v1-appendix-b-prompts.md`
- Appendix C — SQL, HTTP API, events, example agent, UI, Docker: `docs/superpowers/plans/pipeotter-v1-appendix-c-contracts.md`

## Global Constraints

- Node `>=22`; plain ESM JavaScript in `.mjs` files with JSDoc types; no TypeScript, no bundler, no build step.
- Tests: `node:test` + `node:assert/strict`. Root `npm test` runs `node --test --test-concurrency=1 "packages/*/test/**/*.test.mjs" "examples/*/test/**/*.test.mjs" "test/**/*.test.mjs"`. Every test must pass offline; tests that need a real Claude login are in files named `*.live.test.mjs`, excluded from `npm test`, run with `npm run test:live`.
- Package names, exactly: `@pipeotter/runtime`, `@pipeotter/brain-claude-code`, `pipeotter` (bin `pipeotter`), `create-pipeotter` (bin `create-pipeotter`), `@pipeotter/testing`. All `"version": "0.1.0"`, `"type": "module"`, `"license": "UNLICENSED"`, `"publishConfig": { "registry": "https://npm.pkg.github.com" }`.
- Vocabulary (use these words in code, logs, docs, UI): agent, brain, maker, checker, fast, tool, skill, workflow, bench, gates, sign-off (`signoff` in code), lockdown, rehearsal, caps, triage, cycle, runs, journal, recall, clock, pulse, trials. Strategies: `plan-and-act`, `freeform`.
- **Naming guard:** Task 1 adds a test that fails if certain third-party names appear in the repo (Appendix C.8). Do not add any other project's product names to code or docs.
- Agent folder format: `format: 1` in `AGENT.md` frontmatter.
- Gate denials are values, never exceptions: `{ ok: false, error: 'gate_denied', reason, message }` with `reason` ∈ `policy_denied | signoff_denied | lockdown | rehearsal | outside_bench | invalid_input`.
- Sign-off permits only the exact string `'signed'`. No sign-off handler ⇒ denied.
- Brains never run tools. The only exception is `hands: 'files'` (Claude's own Read/Write/Edit/Glob), confined to the bench by a hook (Appendix A.4).
- Defaults: `runs.concurrency 2`, `runs.maxQueue 20`, caps `{ maxIterations 25, maxCostUsd 5, maxTokens 500000, timeoutMs 600000 }`, cycle `{ maxPlanRejects 2, maxStepRejects 2, maxReplans 3, checkPolicy 'irreversible' }`, `compact.maxResultChars 4000`, brains `{ retries 3, backoffMs 1000 }`, `bench.chatIdleMs 3600000`, `bench.keepJobs false`, HTTP `host 127.0.0.1`, `port 3000`; brain specs default `maker claude-code/sonnet`, `checker claude-code/opus`, `fast claude-code/haiku`.
- Logging: `createLogger({ level })` in `packages/runtime/src/log.mjs` writes JSON lines to stderr `{ at, level, msg, ...fields }`; level from `PIPEOTTER_LOG` (default `info`). Never log tokens/keys; full tool args only at `debug`.
- Errors: classes in `packages/runtime/src/errors.mjs`, each with a stable `code`: `AgentInvalid(problems)` (`agent_invalid`), `QueueFullError` (`queue_full`), `JournalDivergence(expected, actual)` (`journal_divergence`), `BrainError(code, message, { retryable })`, `ToolFailed(result)` (`tool_failed`), `ProtocolError(message)` (`protocol`).
- Commits: conventional style (`feat(runtime): …`), at least one per task.
- Dependencies: caret ranges on the current major at implementation time (`zod@^4`, `express@^5`, `gray-matter@^4`, `croner@^9`, `commander@^14`, `@modelcontextprotocol/sdk@^1`). No other runtime dependencies without a note in the commit.

## Review Focus

1. **Third-party skill with unusual frontmatter** (missing our extension fields, unknown extra fields, CRLF line endings, no frontmatter): loads with safe defaults or is reported by validation with a named problem — never a crash. Test owned by Task 3.
2. **Brain reply that does not match the schema** (missing field, wrong enum, prose instead of JSON): re-asked once with the Appendix B.10 correction, counted against caps; a second failure ends the run with `error.code = 'protocol'`; nothing throws out of the cycle. Tests owned by Task 9 and Task 12.
3. **Paths escaping the bench** (`../x`, absolute outside, symlink inside the bench pointing out) in tool args or in `hands: files` writes: denied with `outside_bench`. Tests owned by Tasks 5, 6 and 8.
4. **Restart while waiting for sign-off on an irreversible tool:** after restart the run asks again and the tool runs at most once. Tests owned by Tasks 12, 15 and 21.
5. **More requests than `runs.concurrency`:** extra runs queue FIFO; beyond `maxQueue` the API answers `429 queue_full`; nothing is dropped. Tests owned by Tasks 11 and 19.

---

## File Structure

```
pipeotter/
├── package.json                       workspaces, scripts
├── test/names.test.mjs                naming guard
├── SAFETY.md                          safety rules (Task 6)
├── packages/
│   ├── runtime/
│   │   ├── package.json               exports: "." → src/index.mjs, "./internal" → src/internal.mjs
│   │   └── src/
│   │       ├── index.mjs              public API: defineTool, defineWorkflow, defineConfig, z, start
│   │       ├── internal.mjs           CLI/testing only
│   │       ├── define.mjs  config.mjs  errors.mjs  log.mjs
│   │       ├── loader/{agent-md,tools,skills,workflows,index,validate}.mjs
│   │       ├── bench/local.mjs
│   │       ├── brains/{registry,prices}.mjs
│   │       ├── core/{sh,gates,caps,schemas,reply,compact,cycle,plan-and-act,freeform,triage,recall,clock,execute}.mjs
│   │       ├── core/prompts/*.mjs     Appendix B
│   │       ├── store/{db,runs,journal,events}.mjs
│   │       ├── workflow/runner.mjs
│   │       ├── http/{server,pulse,mcp}.mjs
│   │       ├── chat/index.html
│   │       ├── skills-install.mjs
│   │       └── start.mjs
│   ├── brain-claude-code/{src/index.mjs, hooks/bench-guard.mjs, test/}
│   ├── cli/{bin/pipeotter.mjs, src/commands/*.mjs, src/templates/*, test/}
│   ├── create-agent/{bin/create.mjs, template/**, test/}
│   └── testing/src/{index,mock-brain,trials,helpers}.mjs + test/
├── docker/{Dockerfile.base, smoke.sh}
└── examples/hello-agent/              Appendix C.6
```

Tests mirror source: `packages/<pkg>/test/<module>.test.mjs`. Shared helpers in `packages/testing/src/helpers.mjs`: `tempDir() → Promise<string>` (under `os.tmpdir()`, removed after the test file), `copyFixture(src) → Promise<string>` (copy to a temp dir, return it).

---

### Task 1: Monorepo skeleton and naming guard

**Files:**
- Create: `package.json`, `packages/{runtime,brain-claude-code,cli,create-agent,testing}/package.json` and an empty `src/index.mjs` in each, `test/names.test.mjs`, `SAFETY.md` (title only for now). Extend `.gitignore` with `*.db`.
- Test: `test/names.test.mjs`

**Interfaces:**
- Produces: root `"private": true`, `"type": "module"`, workspaces `["packages/*", "examples/*"]`, `engines.node ">=22"`, scripts `test` (Global Constraints) and `test:live` (`node --test "packages/*/test/**/*.live.test.mjs"`).

- [x] **Step 1: Write the failing test** `test/names.test.mjs` per Appendix C.8, plus `test('root package.json declares workspaces and engines')`.
- [x] **Step 2: Run** `node --test test/names.test.mjs` → FAIL (no package.json).
- [x] **Step 3: Create** the manifests (names/fields from Global Constraints; `cli` has `"bin": { "pipeotter": "bin/pipeotter.mjs" }`; `create-agent` has `"bin": { "create-pipeotter": "bin/create.mjs" }`).
- [x] **Step 4: Run** `npm install && npm test` → PASS.
- [x] **Step 5: Commit** `chore: monorepo skeleton and naming guard`.

---

### Task 2: Public definition API, config, errors, logger

**Files:**
- Create: `packages/runtime/src/{define,config,errors,log}.mjs`; update `src/index.mjs`
- Test: `packages/runtime/test/{define,config}.test.mjs`

**Interfaces:**
- Produces:
  - `defineTool(def) → Tool`; `Tool = { name, description, inputSchema, reversible, idempotent, run }`. Throw `TypeError` naming the field when: `name` not matching `/^[a-z][a-z0-9-]{0,63}$/`; `description` not a non-empty string; `inputSchema` without `.safeParse`; `reversible` not boolean (required, no default); `run` not a function. `idempotent` defaults `false`. Returns `Object.freeze({...})`.
  - `defineWorkflow({ meta, run }) → Workflow` (frozen); validates `meta.name` (same regex), `meta.description`, `meta.tools` (string array), `meta.skills` (optional string array, default `[]`), `meta.trigger` (default `{ onRequest: true, schedule: null }`), `meta.inputSchema` (zod), `run` function.
  - `defineConfig(obj) → obj`.
  - `resolveConfig(user = {}, env = process.env) → Config`: deep-merge of the defaults in Global Constraints with `user` (objects merge, arrays and scalars replace); `host` from `env.PIPEOTTER_HOST` when set; `benchDir` default `'./bench'`; `storePath` default `<benchDir>/pipeotter.db`; `schedules` default `[]`.
  - Error classes and `createLogger` per Global Constraints.
  - `index.mjs` exports exactly `defineTool, defineWorkflow, defineConfig, z, start` (`start` throws `Error('not implemented')` until Task 21).

- [x] **Step 1: Write failing tests:**
  ```js
  test('defineTool requires reversible', () => {
    assert.throws(() => defineTool({ name: 'a', description: 'd', inputSchema: z.object({}), run() {} }), /reversible/);
  });
  test('defineTool rejects bad name', () => {
    assert.throws(() => defineTool({ name: 'Bad Name', description: 'd', inputSchema: z.object({}), reversible: true, run() {} }), /name/);
  });
  test('defineTool freezes and defaults idempotent', () => { /* Object.isFrozen; idempotent === false */ });
  test('defineWorkflow defaults trigger and skills', () => { /* deepEqual { onRequest: true, schedule: null }, [] */ });
  test('resolveConfig deep-merges', () => {
    assert.deepEqual(resolveConfig({ runs: { concurrency: 5 } }).runs, { concurrency: 5, maxQueue: 20 });
  });
  test('resolveConfig reads PIPEOTTER_HOST', () => {
    assert.equal(resolveConfig({}, { PIPEOTTER_HOST: '0.0.0.0' }).host, '0.0.0.0');
  });
  test('public API is exactly five exports', async () => {
    const api = await import('@pipeotter/runtime');
    assert.deepEqual(Object.keys(api).sort(), ['defineConfig', 'defineTool', 'defineWorkflow', 'start', 'z']);
  });
  ```
- [x] **Step 2: Run** `node --test packages/runtime/test/define.test.mjs packages/runtime/test/config.test.mjs` → FAIL.
- [x] **Step 3: Implement.** `z` re-exported from `zod`.
- [x] **Step 4: Run** → PASS.
- [x] **Step 5: Commit** `feat(runtime): define API, config, errors, logger`.

---

### Task 3: Loader — AGENT.md, tools, skills, workflows

**Files:**
- Create: `packages/runtime/src/loader/{agent-md,tools,skills,workflows,index}.mjs`
- Test: `packages/runtime/test/loader.test.mjs`; fixtures `packages/runtime/test/fixtures/agent-basic/` (the Appendix C.6 hello-agent files) and `fixtures/skills-odd/` (built inside the tests)

**Interfaces:**
- Consumes: `defineTool`, `defineWorkflow`, `resolveConfig` (Task 2).
- Produces:
  - `loadAgent(dir) → Promise<Agent>`; never throws for content problems; records them in `problems`.
  - `Agent = { dir, meta: { format, name, brains: { maker, checker, fast } }, identity, config, tools: Map<string,Tool>, skills: Map<string,Skill>, workflows: Map<string,Workflow>, problems: string[] }`. `identity` = AGENT.md body trimmed. `config` = `resolveConfig(default export of agent.config.mjs, if present)`. Missing `brains.*` filled with defaults.
  - `Skill = { name, description, body, dir, tools: string[], hands: 'none'|'files', brains: { maker?, checker? }, strategy: 'plan-and-act'|'freeform', scripts: string[] }`. Defaults `tools []`, `hands 'none'`, `strategy 'plan-and-act'`. `tools` accepted as YAML list or comma-separated string. `scripts` = sorted paths relative to the skill dir under `scripts/` (recursive).
  - Discovery: tools `tools/*/tool.mjs` (default export), skills `skills/*/SKILL.md`, workflows `workflows/*/workflow.mjs` (default export). Import with `pathToFileURL(file).href + '?v=' + mtimeMs`.
  - Problem strings (exact): `AGENT.md missing`; `AGENT.md: invalid frontmatter (<msg>)`; `tools/<dir>: <error message>`; `skills/<dir>: missing name/description`; `skills/<dir>: name "<n>" differs from folder name`; `skills/<dir>: invalid hands "<v>"`; `skills/<dir>: invalid strategy "<v>"`; `workflows/<dir>: <error message>`.

- [x] **Step 1: Write failing tests:**
  - `loads basic agent` — 2 tools, 1 skill, 1 workflow; `meta.name === 'hello-agent'`; `identity` starts with `# Who you are`; no problems.
  - `plain third-party skill gets defaults` — `---\nname: plain\ndescription: d\n---\nbody` → `tools []`, `hands 'none'`, `strategy 'plan-and-act'`.
  - `CRLF skill loads` — same with `\r\n`.
  - `unknown frontmatter keys ignored` — extra `license: MIT` → loads, no problem.
  - `skill without frontmatter is a problem, not a crash` — `problems` contains `skills/nofront: missing name/description` (Review Focus 1).
  - `lists bundled scripts` — `scripts/a.py`, `scripts/sub/b.sh` → `['scripts/a.py', 'scripts/sub/b.sh']`.
  - `missing AGENT.md recorded`.
  - `tool module throwing is recorded` — tool without `reversible` → problem `tools/<dir>: …reversible…`.
- [x] **Step 2: Run** → FAIL. **Step 3: Implement** (gray-matter). **Step 4: Run** → PASS.
- [x] **Step 5: Commit** `feat(runtime): agent folder loader`.

---

### Task 4: Startup validation

**Files:** Create `packages/runtime/src/loader/validate.mjs`; Test `packages/runtime/test/validate.test.mjs`

**Interfaces:**
- Consumes: `Agent` (Task 3).
- Produces: `validateAgent(agent) → { ok, problems }`; `problems` = `agent.problems` plus (exact):
  - `AGENT.md format <n> not supported (expected 1)`
  - `skill "<s>" uses missing tool "<t>"` / `workflow "<w>" uses missing tool "<t>"`
  - `workflow "<w>" uses missing skill "<s>"`
  - `name "<n>" used by more than one skill/workflow`
  - `brain "<spec>" for <role> must look like driver/model`
  - `workflow "<w>": invalid schedule "<cron>"` (check with `new Cron(expr, { paused: true })` in try/catch, then `.stop()`)

- [x] **Step 1: Failing tests:** one per string (minimal in-memory `Agent` objects), plus `hello-agent fixture is ok`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5: Commit** `feat(runtime): startup validation`.

---

### Task 5: Bench and sh

**Files:** Create `packages/runtime/src/bench/local.mjs`, `src/core/sh.mjs`; Test `packages/runtime/test/{bench,sh}.test.mjs`

**Interfaces:**
- Produces:
  - `createBench({ root }) → Bench`:
    - `forJob(runId) → Promise<string>` absolute `<root>/jobs/<runId>` (created).
    - `forChat(chatId) → Promise<string>` absolute `<root>/chats/<chatId>`; creates/touches `<dir>/.active`.
    - `remove(dir) → Promise<void>` — throws unless `dir` is inside `root`.
    - `sweepChats({ idleMs, now = Date.now() }) → Promise<string[]>` removes chat dirs whose `.active` mtime is older than `idleMs`.
    - `contains(baseDir, target) → Promise<boolean>`: resolve `target` against `baseDir`; walk up to the nearest existing ancestor, `fs.realpath` it, re-append the remainder; true iff `path.relative(await realpath(baseDir), result)` is `''` or neither starts with `..` nor is absolute.
  - `createSh(cwd) → sh(cmd, args = [], { input, timeoutMs = 120000, env } = {}) → Promise<{ code, stdout, stderr }>` using `child_process.execFile` (`shell: false`, `cwd`, `maxBuffer: 10 MiB`, env `{ PATH, HOME, LANG, ...env }`); non-zero exit returns `code`; rejects only on spawn failure or timeout (`Error('sh timeout')`).

- [x] **Step 1: Failing tests:** `forJob creates jobs/<id>`; `forChat touches .active`; `sweepChats removes only idle chats` (set mtime with `fs.utimes`); `remove refuses outside root`; `contains`: `'a/b.txt'` → true, `'../x'` → false, `'/etc/passwd'` → false, symlink `<bench>/link → os.tmpdir()` then `'link/x'` → false (Review Focus 3); `sh runs in cwd`; `sh passes args literally` (`process.execPath`, `['-e', 'process.stdout.write(process.argv[1])', 'a; rm x']` → `a; rm x`); `sh timeout rejects`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5: Commit** `feat(runtime): local bench and sh`.

---

### Task 6: Gates and safety rules

**Files:** Create `packages/runtime/src/core/gates.mjs`; fill `SAFETY.md`; Test `packages/runtime/test/gates.test.mjs`

**Interfaces:**
- Consumes: `Tool` (2), `bench.contains`, `createSh` (5).
- Produces: `createGates({ defaultPolicy = 'allow', policies = {}, lockdown = false, rehearsal = false, signoff = null, bench }) → { execute(tool, { args, benchDir, signal, context = {} }) → Promise<Result> }`,
  `Result = { ok: true, value } | { ok: false, error: 'gate_denied', reason, message } | { ok: false, error: 'tool_error', message }`. Order:
  1. `tool.inputSchema.safeParse(args)`; failure ⇒ `invalid_input`, `message` = first 3 zod issues as `path: message` joined by `; `.
  2. Collect every string in the parsed args (deep) that is absolute, starts with `~/`, or has a `..` path segment; any not contained in `benchDir` ⇒ `outside_bench`.
  3. `lockdown && tool.reversible === false` ⇒ `lockdown`.
  4. `policies[tool.name]`: `'deny'` ⇒ `policy_denied`; `'allow'` ⇒ skip 5; `'signoff'` ⇒ go to 5.
  5. `tool.reversible === false` or policy `'signoff'`: `signoff` null ⇒ `signoff_denied` (`'no sign-off handler configured'`); else `await signoff({ tool: tool.name, args: parsed, context })`; anything other than exact `'signed'` ⇒ `signoff_denied`.
  6. No explicit policy and `defaultPolicy === 'deny'` ⇒ `policy_denied`.
  7. `rehearsal` ⇒ `rehearsal`, `message: 'would run <name> with <JSON args>'`, tool not run.
  8. `value = await tool.run({ args: parsed, sh: createSh(benchDir), bench: benchDir, signal })` ⇒ `{ ok: true, value }`; throw ⇒ `tool_error`.
  `SAFETY.md`: the six rules of spec §5.10, each followed by the names of the tests that enforce it.

- [x] **Step 1: Failing tests** (fake tools counting calls):
  ```js
  test('irreversible without signoff handler is denied', async () => {
    const r = await createGates({ bench }).execute(irreversibleTool, { args: { x: 1 }, benchDir });
    assert.deepEqual([r.ok, r.reason], [false, 'signoff_denied']);
    assert.equal(irreversibleTool.calls, 0);
  });
  ```
  and `only exact 'signed' permits` (`'yes'`, `'Signed'`, `true` denied; `'signed'` runs); `signoff receives tool name and parsed args`; `lockdown beats per-tool allow`; `reversible tools run under lockdown`; `policy deny`; `defaultPolicy deny`; `invalid args → invalid_input, run not called`; `outside_bench for ../ and absolute paths in nested args` (Review Focus 3); `rehearsal never calls run`; `tool throwing → tool_error value (no throw)`; `run receives sh bound to bench`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5: Commit** `feat(runtime): gates and safety rules`.

---

### Task 7: Brain registry, prices, retry; mock brain

**Files:** Create `packages/runtime/src/brains/{registry,prices}.mjs`, `packages/testing/src/{index,mock-brain,helpers}.mjs`; Test `packages/runtime/test/brains.test.mjs`, `packages/testing/test/mock-brain.test.mjs`

**Interfaces:**
- Produces:
  - **Driver contract:** `{ name: string, ask(req) → Promise<AskResult> }`;
    `req = { model, role: 'maker'|'checker'|'fast', system, prompt, session: string|null, cwd, hands: 'none'|'files', readDirs?: string[], schema?: ZodType, schemaName?: string, attachments?: Array<{ type: 'image', path }>, onEvent?: (evt) => void, signal?, timeoutMs? }`;
    `evt = { kind: 'thinking', text } | { kind: 'usage', usage }`;
    `AskResult = { text, data?, session: string|null, usage: { inputTokens, outputTokens, costUsd: number|null } }`.
  - `createBrains({ drivers, retries = 3, backoffMs = 1000, sleep, log }) → { ask(spec, req) → Promise<AskResult> }`:
    - `spec` `'<driver>/<model>'`; unknown driver ⇒ `BrainError('brain_unavailable', 'unknown brain driver "<d>"')`.
    - Retries errors with `retryable === true`: up to `retries` more attempts, waiting `backoffMs * 2 ** (attempt - 1)` (1000, 2000, 4000); abort signal stops retrying.
    - Non-`BrainError` errors wrapped as `BrainError('brain_unavailable', message)`.
    - With `req.schema` and no `data`: `extractJson(text)` (Task 9) then `schema.safeParse`; invalid ⇒ `BrainError('bad_output', zodMessage)` (not retried). With `data`: `schema.safeParse(data)` too.
    - Null `costUsd` filled with `costFor(model, usage)`.
  - `costFor(model, { inputTokens, outputTokens }) → number` (USD per 1M tokens): `haiku { in 1, out 5 }`, `sonnet { in 3, out 15 }`, `opus { in 15, out 75 }`, `default { in 3, out 15 }`, matched by substring of `model`.
  - `mockBrain(script) → Driver` (name `'claude-code'`) per Appendix C.5; `@pipeotter/testing` exports `mockBrain`, `tempDir`, `copyFixture` (and `defineTrial`, `runTrials` after Task 24).
  - Note: Task 9 defines `extractJson`; implement Task 7's fallback by importing it — create `core/reply.mjs` with `extractJson` in this task (tested in Task 9).

- [x] **Step 1: Failing tests:** `retries retryable then succeeds` (fails twice, succeeds; sleep stub calls `[1000, 2000]`); `gives up after retries with brain_unavailable`; `brain_auth not retried`; `unknown driver named in error`; `fills cost from price table` (`sonnet`, 1M in + 1M out ⇒ 18); `validates schema from text fallback`; `bad_output when text does not match schema`; mock: `replays per role in order`, `object reply sets data`, `throw reply rejects with code`, `records calls`, `runs out → clear error`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5: Commit** `feat: brain registry and mock brain`.

---

### Task 8: Claude Code brain driver (`claude -p`)

**Files:** Create `packages/brain-claude-code/src/index.mjs`, `packages/brain-claude-code/hooks/bench-guard.mjs`, fixtures per Appendix A.5; Test `packages/brain-claude-code/test/{driver,bench-guard}.test.mjs`, `test/driver.live.test.mjs`

**Interfaces:**
- Consumes: driver contract (Task 7).
- Produces (all exported):
  - `createClaudeCodeBrain({ bin = 'claude', spawn = child_process.spawn, env = process.env, guardPath } = {}) → Driver` named `'claude-code'`; `guardPath` defaults to the absolute path of `hooks/bench-guard.mjs`.
  - `buildArgs(req, { guardPath }) → string[]` per Appendix A.1, in this order: `-p`, `--output-format`, `stream-json`, `--verbose`, `--include-partial-messages`, `--model`, model, `--system-prompt`, system; tools flags (brain-only `--tools ""`; files `--tools Read,Write,Edit,Glob --permission-mode acceptEdits --settings <json>`; readDirs `--tools Read,Glob --add-dir …dirs --settings <json>`); `--setting-sources`, `""`, `--strict-mcp-config`, `--disable-slash-commands`; session flags (maker with session ⇒ `--resume <id>`; checker/fast ⇒ `--no-session-persistence`, never `--resume`); `--json-schema <JSON.stringify(z.toJSONSchema(req.schema))>` when `req.schema`; `--input-format stream-json` when attachments.
  - `buildEnv(req, env) → object`: only `PATH, HOME, LANG, CLAUDE_CODE_OAUTH_TOKEN, ANTHROPIC_API_KEY` (when present) plus `PIPEOTTER_BENCH` (= `req.cwd`), `PIPEOTTER_READ_DIRS`, `PIPEOTTER_HANDS` (`files` | `read`) when relevant.
  - `parseStream(lines: AsyncIterable<string>, onEvent) → Promise<{ text, data, session, usage, isError, apiErrorStatus, denials, sawResult }>` per Appendix A.2–A.3.
  - `classifyError({ exitCode, isError, apiErrorStatus, text, stderr, sawResult }) → { retryable, code }` per Appendix A.3.
  - `ask(req)`: spawn `bin` with `buildArgs`, `cwd: req.cwd`, `env: buildEnv`; write `req.prompt` to stdin and end it (with attachments: one stream-json line `{"type":"user","message":{"role":"user","content":[{"type":"text","text":prompt}, {"type":"image","source":{"type":"base64","media_type":"image/png","data":"…"}}]}}`, media type from extension); read stdout with `readline`; collect stderr. Abort ⇒ SIGTERM, SIGKILL after 5000 ms, reject `BrainError('brain_unavailable', 'aborted')`. Timeout (`req.timeoutMs`, default 300000) ⇒ same with `'timeout'`, `retryable: true`. Error per `classifyError` ⇒ throw `BrainError(code, text || stderr, { retryable })`. Success ⇒ `AskResult` with `session` = `null` for checker/fast.
  - `hooks/bench-guard.mjs`: exactly Appendix A.4; fail closed.

- [x] **Step 1: Failing tests** (fake `spawn` returning `{ stdout: Readable.from(lines), stderr: Readable.from([]), stdin: Writable that captures, on('close', cb) with the fixture exit code, kill() }`):
  `brain-only args have --tools "" and no --resume for checker`; `maker with session passes --resume`; `fast passes --no-session-persistence`; `hands files uses Read,Write,Edit,Glob, acceptEdits and --settings containing guard path`; `readDirs uses Read,Glob and --add-dir`; `schema adds --json-schema`; `buildEnv passes only allowed vars`; `text-ok → text "ok", session "s-1", 599 in / 4 out, cost 0.0001`; `thinking deltas reach onEvent in order ("o","k")`; `structured → data`; `model-404 → brain_unavailable not retryable`; `rate-limit → retryable`; `auth → brain_auth`; `exit 1 without result line → retryable`; `abort kills child`; `prompt written to stdin, not argv`.
  bench-guard (spawn `node hooks/bench-guard.mjs` with JSON on stdin): `allows write inside bench (no output)`; `denies write outside with outside_bench JSON`; `denies symlink escape`; `read mode denies Write`; `read mode allows Read inside PIPEOTTER_READ_DIRS`; `malformed stdin → deny`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5: Live test** `driver.live.test.mjs` (skipped unless `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`): haiku brain-only "Reply with exactly: ok" → text includes `ok`, `costUsd > 0`; haiku with schema `z.object({ choice: z.enum(['A','B']), reason: z.string() })` and prompt "A costs 5, B costs 3. Pick the cheaper." → `data.choice === 'B'`; haiku `hands: 'files'` in a temp bench, asked to write `a.txt` inside and `../outside.txt` → `a.txt` exists, outside file does not.
- [x] **Step 6: Commit** `feat(brain-claude-code): claude -p driver and bench guard`.

---

### Task 9: Schemas, JSON extraction, prompts

**Files:** Create `packages/runtime/src/core/schemas.mjs`, complete `src/core/reply.mjs`, `src/core/prompts/*.mjs`; Test `packages/runtime/test/{reply,prompts}.test.mjs`

**Interfaces:**
- Produces:
  - Schemas exactly as Appendix B.0.
  - `extractJson(text) → { ok: true, value } | { ok: false, error }`: strips a ```` ```json ```` / ```` ``` ```` fence when present, else takes the first balanced top-level `{…}` (string-aware brace matching); `JSON.parse`.
  - `correctionPrompt(zodError) → string` (B.10).
  - Prompt builders (pure, deterministic, exact copy of Appendix B): `buildSystem({ identity, skill, tools })`, `buildCheckerSystem({ identity })`, `buildTurnState({ task, plan, stepSummaries, current, lastResult, feedback, instruction })`, `planInstruction()`, `stepInstruction(step)`, `replanInstruction(reason)`, `finalInstruction()`, `freeformInstruction()`, `checkPlanPrompt({ task, plan, tools })`, `checkStepPrompt({ task, step, tool, args, reversible, stepSummaries })`, `checkDecisionPrompt({ question, context, proposal })`, `triagePrompts({ agent, text }) → { system, prompt }`, `decidePrompt({ question, context, feedback })`, `buildSystemForBuild({ identity, skill })`, `buildPrompt({ input, feedback })`, `summaryPrompt({ stepGoal, value, max })`, `chatPrompt({ turns, memories, text })`.

- [x] **Step 1: Failing tests:** `extractJson handles fenced, bare, and prose-wrapped JSON`; `extractJson fails on prose only` (Review Focus 2); `braces inside strings don't confuse extraction`; `each schema accepts a valid example and rejects a missing field`; `buildSystem lists only given tools, sorted, irreversible marked`; `buildSystem with no tools says so`; `buildSystem is byte-identical across calls`; `turn state shows only the latest raw result` (three finished steps → only the third's raw text; the first two only as summaries); `turn state checklist markers [x] [>] [ ] [!]`; `triage catalog has descriptions but not skill bodies`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5: Commit** `feat(runtime): reply schemas and prompts`.

---

### Task 10: Caps

**Files:** Create `packages/runtime/src/core/caps.mjs`; Test `packages/runtime/test/caps.test.mjs`

**Interfaces:**
- Produces: `createCaps(limits, { restore = null, now = Date.now } = {}) → Caps` with `charge({ inputTokens, outputTokens, costUsd })`, `tick()` (one maker call), `exceeded() → null | { reason }` checking `iterations`, `cost`, `tokens`, `time` in that order (`>=` limit), `snapshot() → { iterations, tokens, costUsd, elapsedMs }`, `limits`. `restore` adds a prior snapshot's totals; elapsed time continues from `restore.elapsedMs`.

- [x] **Step 1: Failing tests:** each reason at its limit; order when several exceed; `null costUsd charges tokens only`; `snapshot/restore round-trip`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): caps`.

---

### Task 11: Store, runs queue, journal, event log

**Files:** Create `packages/runtime/src/store/{db,runs,journal,events}.mjs`; Test `packages/runtime/test/{runs,journal,events}.test.mjs`

**Interfaces:**
- Produces:
  - `openStore(path) → { db, close() }`, schema Appendix C.1.
  - `createRuns({ store, concurrency, maxQueue, execute, log }) → Runs`:
    - `submit({ kind, name = null, input = {}, chatId = null }) → { id }`; `QueueFullError` when the `queued` count ≥ `maxQueue`.
    - Pump: while active (`running` + `waiting`) < `concurrency`, take the lowest-`seq` queued run, set `running`, call `execute(run, ctl)`; resolve `{ status, output, error }` ⇒ store them; throw ⇒ `failed` `{ code: 'internal', message }`.
    - `ctl = { waitFor({ kind, question, payload }) → Promise<answer>, setSession(id), saveCaps(snapshot), emit(event), signal }`.
    - `waitFor` persists `status 'waiting'` + `waiting`; resolves on `answer(runId, value)` (in-memory resolver map).
    - `answer(id, value)`: not waiting ⇒ throw `Error('not_waiting')`; else clear `waiting`, set `running`, resolve.
    - `get(id)`, `list({ limit = 50 })` newest first, `on('update', fn)` with the API-shaped Run (Appendix C.3) on every change.
    - `resumeAll()` — on boot, runs in `running`/`waiting` are set to `queued` (keeping `seq`) and pumped; the journal makes re-execution safe.
  - `createJournal(store, runId) → { replay(kind, key), record(kind, key, value), entries() }`: cursor-based per Appendix C.1 `journal` table; `replay` returns `{ hit: true, value }` when the entry at the cursor matches kind+key (advances), throws `JournalDivergence` when it exists but differs, `{ hit: false }` when none; `record` inserts at the cursor and advances.
  - `createEventLog(store) → { append(runId, event) → storedEvent (adds seq, at), list(runId) }`; keeps the newest 500 per run.

- [x] **Step 1: Failing tests:** `runs respects concurrency and FIFO` (deferred executes, concurrency 2, three submits → `['running','running','queued']`; resolving the first starts the third); `queue full throws QueueFullError` (Review Focus 5); `waitFor sets waiting; answer resumes`; `answer on non-waiting throws not_waiting`; `resumeAll requeues running and waiting in seq order`; `journal replays in order then records new entries`; `journal divergence throws`; `store survives reopen`; `event log assigns seq and trims to 500`.
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5: Commit** `feat(runtime): store, runs, journal, event log`.

---

### Task 11a: Result compaction

**Files:** Create `packages/runtime/src/core/compact.mjs`; Test `packages/runtime/test/compact.test.mjs`

**Interfaces:**
- Consumes: Brains (7), `summaryPrompt`, `SummaryReply` (9).
- Produces: `createCompactor({ brains, fastSpec, maxResultChars = 4000, emit = () => {} }) → Compactor`:
  - `shrink({ value, benchDir, seq, stepGoal }) → Promise<{ text, full, savedTo? }>`: `text0 = typeof value === 'string' ? value : JSON.stringify(value, null, 2)`. `text0.length <= maxResultChars` ⇒ `{ text: text0, full: true }`. Else write `text0` to `<benchDir>/results/<seq>.json`, ask `fast` (`summaryPrompt` max 1500, schema `SummaryReply`), return `{ text: summary + '\n(full result saved: results/<seq>.json)', full: false, savedTo: 'results/<seq>.json' }` and `emit({ type: 'compact', from: text0.length, to: text.length, savedTo })`.
  - `summarizeStep({ stepGoal, value }) → Promise<string>`: value text ≤ 200 chars ⇒ verbatim with newlines as spaces; else `fast` summary (max 200).
  - Any fast-role failure ⇒ `text0.slice(0, maxResultChars) + '\n(truncated)'` / `text0.slice(0, 200)`; never throws.

- [x] **Step 1: Failing tests:** `small result passes through without brain call`; `large result saved and summarised by fast`; `compact event has sizes and savedTo`; `short step summary verbatim`; `fast failure falls back to truncation`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): result compaction`.

---

### Task 12: Cycle and plan-and-act (maker/checker)

**Files:** Create `packages/runtime/src/core/{cycle,plan-and-act}.mjs`; Test `packages/runtime/test/plan-and-act.test.mjs`

**Interfaces:**
- Consumes: Brains (7), schemas/prompts/`correctionPrompt` (9), Gates (6), Caps (10), Journal (11), Compactor (11a).
- Produces: `runCycle(opts) → Promise<{ status: 'done'|'failed'|'paused', output?, error? }>` with
  `opts = { agent, skill, task, tools: Tool[], brains, gates, caps, journal, compactor, benchDir, config, emit, session, setSession, saveCaps, signal }`; dispatches on `skill.strategy` to `planAndAct(opts)` or `freeform(opts)` (Task 13).
- Shared helper in `cycle.mjs` (also used by Tasks 13, 15, 18):
  `askJournaled(opts, { role, spec, system, prompt, schema, schemaName, key, hands = 'none', readDirs, cwd }) → Promise<data | text>`:
  1. `journal.replay('ask', key)` hit ⇒ return the recorded value.
  2. `brains.ask(spec, { … , session: role === 'maker' ? currentSession : null, onEvent })`, where `onEvent` forwards `thinking` as `emit({ type: 'thinking', role, callId: key, text })`.
  3. `BrainError('bad_output')` ⇒ re-ask once with `prompt + '\n\n' + correctionPrompt(err)`; a second failure ⇒ throw `ProtocolError`.
  4. `caps.charge(usage)`; maker ⇒ `caps.tick()`; `emit({ type: 'cost', costUsd, tokens, iterations, caps: limits })`; `saveCaps(caps.snapshot())`; maker ⇒ `setSession(result.session)`.
  5. `journal.record('ask', key, data ?? text)`; return it.
- Specs: maker `skill.brains.maker ?? agent.meta.brains.maker`; checker likewise; fast `agent.meta.brains.fast`. Maker system = `buildSystem({ identity, skill, tools })` computed once per run; checker system = `buildCheckerSystem({ identity })`.
- **plan-and-act algorithm:**
  1. Plan: maker `PlanReply` (key `plan:0`); `emit plan` (all `pending`).
  2. Check plan: checker `Verdict` (`checkPlanPrompt`, key `check-plan:<n>`); `emit check`. Rejected ⇒ maker replans with the feedback (`PlanReply`, key `plan:<n+1>`), at most `maxPlanRejects` times; then `failed` `plan_rejected`.
  3. For each step: `emit step started`, `emit plan` (that step `current`). Loop (turn `t` from 0):
     - maker `StepReply` with `buildTurnState(... stepInstruction(step))` (key `step:<id>:<t>`).
     - `tool_call`: tool not in `tools` ⇒ `lastResult = 'Unknown tool "<name>". Use only the listed tools.'`, next turn. Irreversible tool or `checkPolicy === 'all'` ⇒ checker `Verdict` (`checkStepPrompt`, key `check-step:<id>:<t>`), `emit check`; rejected ⇒ `feedback` for the next turn, counting toward `maxStepRejects`; exhausted ⇒ `failed` `step_rejected`. Then `emit tool_call`; `result = journal.replay('tool', '<id>:<t>:<name>')` or (`gates.execute` then `journal.record('tool', …)`) — a completed tool never runs twice; `emit tool_result` (`preview` = first 500 chars, `denied` when gate-denied). `lastResult = await compactor.shrink(...)` for ok values; denials ⇒ `Denied (<reason>): <message>`; errors ⇒ `Tool error: <message>`.
     - `step_done`: `stepSummaries[id] = summary || await compactor.summarizeStep(...)`; `emit step done`; next step.
     - `replan`: maker `PlanReply` (`replanInstruction(reason)`) replaces the remaining steps (at most `maxReplans`, else `failed` `max_replans`); re-check as in 2.
     - `give_up` ⇒ `failed` `gave_up` with the reason.
     - Two `tool_error`s in a row on one step ⇒ automatic replan with reason `tool failed: <message>`.
     - After every brain call: `caps.exceeded()` ⇒ return `paused` with `error.code = 'caps:<reason>'`.
  4. Final: maker `FinalReply` (key `final`); `emit answer`; `{ status: 'done', output: { answer } }`.
  - `ProtocolError` ⇒ `failed` `protocol`; `BrainError` ⇒ `failed` with its code. `runCycle` never throws.
  - Sign-off happens inside `gates.execute` via the handler wired in Task 18.

- [x] **Step 1: Failing tests** (mockBrain, fake tools, temp store):
  `happy path: plan → check → tool → step_done → final → done`; `emits thinking, plan, step, tool_call, tool_result, check, cost, answer` (ordered subsequence); `maker prompt never contains an earlier step's raw result`; `maker system prompt identical across turns`; `checker gets no session and the checker system`; `plan rejection feeds feedback into replan prompt`; `plan rejected maxPlanRejects+1 times → failed plan_rejected`; `irreversible step checked before gates`; `step rejected too often → failed step_rejected`; `two tool errors → replan`; `invalid maker reply re-asked once with correction, then failed protocol` (Review Focus 2); `caps exceeded → paused caps:iterations`; `resume after abandoned sign-off runs the tool once` (Review Focus 4: sign-off handler never resolves; abandon; new `runCycle` with the same journal and a handler returning `'signed'`; irreversible tool ran exactly once overall).
- [x] **Step 2–4:** FAIL → implement → PASS.
- [x] **Step 5: Commit** `feat(runtime): plan-and-act cycle with maker/checker`.

---

### Task 13: Freeform strategy

**Files:** Create `packages/runtime/src/core/freeform.mjs`; Test `packages/runtime/test/freeform.test.mjs`

**Interfaces:** `freeform(opts)` with the same `opts`/result as Task 12. Loop: maker `FreeformReply` with `buildTurnState({ task, plan: null, stepSummaries, lastResult, instruction: freeformInstruction() })` (key `turn:<n>`); `tool_call` ⇒ the same check / gates / journal / compaction / events as Task 12 (checker on irreversible); `done` ⇒ `emit answer`, `done`. Each completed tool call adds `stepSummaries['t<n>']` via `summarizeStep`. Caps after each call.

- [x] **Step 1: Failing tests:** `loops tool calls until done`; `irreversible call checked by checker`; `caps stop as paused`; `emits the same events as plan-and-act except plan/step`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): freeform strategy`.

---

### Task 14: Triage

**Files:** Create `packages/runtime/src/core/triage.mjs`; Test `packages/runtime/test/triage.test.mjs`

**Interfaces:**
- Produces: `triage({ agent, text, brains, emit }) → Promise<{ kind: 'skill', name } | { kind: 'workflow', name, input } | { kind: 'chat' } | { kind: 'none', reason }>`. One `fast` call (`triagePrompts`, schema `TriageReply`, thinking forwarded). Rules: `needsAction false` ⇒ `chat`; `kind 'none'` ⇒ `none` with `reason`; unknown name or workflow with `onRequest: false` ⇒ `none` `unknown "<name>"`; workflow input: drop `null` values, `meta.inputSchema.safeParse`, failure ⇒ `none` `missing or invalid input: <zod message>`; brain failure ⇒ `none` `triage unavailable: <message>`. Zero skills and zero workflows ⇒ `chat` without a brain call.

- [x] **Step 1: Failing tests:** `routes to skill`; `routes to workflow with parsed input`; `plain question → chat`; `action with no match → none`; `hallucinated name → none`; `invalid workflow input → none with zod message`; `no skills/workflows → chat without brain call`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): triage`.

---

### Task 15: Workflow runner (tool, decide, build, replay)

**Files:** Create `packages/runtime/src/workflow/runner.mjs`; Test `packages/runtime/test/workflow.test.mjs`

**Interfaces:**
- Consumes: Gates (6), Brains (7), prompts/schemas (9), Caps (10), Journal (11), Compactor (11a), `askJournaled` (12).
- Produces: `runWorkflow({ agent, workflow, input, brains, gates, caps, journal, compactor, benchDir, config, waitFor, emit, signal, setSession, saveCaps }) → Promise<{ status, output?, error? }>`. Validates `input` with `meta.inputSchema` first (invalid ⇒ `failed` `invalid_input`), then calls `workflow.run(ctx)`; `n` = call counter across `tool`/`decide`/`build`:
  - `tool(name, args)`: not in `meta.tools` ⇒ throw `ToolFailed({ ok: false, error: 'gate_denied', reason: 'policy_denied', message: 'tool not listed in workflow meta.tools' })`. Key `w<n>:<name>`; replay hit ⇒ recorded result. Else `emit tool_call` → `gates.execute` → `journal.record('tool', …)` → `emit tool_result`. Ok ⇒ return `value`; else throw `ToolFailed(result)`.
  - `decide({ question, context, returns, check = true, brain, skill })`: key prefix `w<n>:decide`. `contextText = (await compactor.shrink({ value: context, … })).text`; maker (`brain ?? maker spec`; system = `buildSystem` with `skill` from `agent.skills.get(skill)` when given and no tools) with `decidePrompt`, schema `returns`; `emit decide { proposal, final: false }`; `check` ⇒ checker `Verdict` (`checkDecisionPrompt`), `emit check`; rejected ⇒ retry with feedback up to `cycle.maxStepRejects`; still rejected ⇒ `answer = await waitFor({ kind: 'input', question, payload: { proposal, feedback } })`, validated with `returns` (invalid ⇒ ask again). `emit decide { final: true }`; record `('decide', key, value)`; return the value.
  - `build({ skill, input })`: key `w<n>:build`. Snapshot bench file mtimes (excluding `results/`); maker call with `hands: 'files'`, `cwd: benchDir`, `readDirs: [skillDir]`, system `buildSystemForBuild`, prompt `buildPrompt({ input })`; diff ⇒ `files` (relative paths); `emit build { files }`; record `{ files, summary: text }`; return it.
  - Also `bench`, `log`, `signal`, `input`.
  - Return value ⇒ `done`. Uncaught `ToolFailed` ⇒ `failed` `tool_failed`. `JournalDivergence` ⇒ `failed` `journal_divergence`. `ProtocolError` ⇒ `failed` `protocol`. Caps after each brain call ⇒ `paused`.

- [x] **Step 1: Failing tests:** `runs fixed steps in order`; `emits tool_call, tool_result, decide, check, build events`; `tool outside meta.tools rejected`; `decide uses maker then checker`; `decide rejected repeatedly asks human via waitFor`; `decide with check:false skips checker`; `build reports files written inside bench` (mock driver writes into `cwd`); `restart while awaiting signoff asks again and runs tool once` (Review Focus 4); `divergent replay fails journal_divergence`; `invalid input fails before run`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): workflow runner`.

---

### Task 16: Recall

**Files:** Create `packages/runtime/src/core/recall.mjs`; Test `packages/runtime/test/recall.test.mjs`

**Interfaces:**
- Produces: `createRecall(store) → { remember({ scope, text }), search(query, { scope, limit = 5 }) → [{ text, scope, createdAt }], addTurn(chatId, role, text), turns(chatId, { limit = 20 }) → [{ role, text, at }] }` (oldest → newest). `search`: words (letters/digits) of the query, each double-quoted, joined with ` OR `; empty ⇒ `[]`.

- [x] **Step 1: Failing tests:** `search finds remembered text`; `scope filter`; `special characters in query don't throw`; `turns ordered and limited`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): recall`.

---

### Task 17: Clock

**Files:** Create `packages/runtime/src/core/clock.mjs`; Test `packages/runtime/test/clock.test.mjs`

**Interfaces:**
- Produces: `createClock({ agent, schedules, submit, Cron = croner.Cron, log }) → { start(), stop(), list() → [{ name, workflow, cron }] }`. Jobs: each workflow with `meta.trigger.schedule` (name = workflow name, input `{}`) plus each `config.schedules` entry `{ name, workflow, cron, input = {} }`. Tick ⇒ `submit({ kind: 'workflow', name: workflow, input })`; `QueueFullError` logged as `warn`, not thrown.

- [x] **Step 1: Failing tests** (fake `Cron` capturing callbacks): `registers workflow schedules`; `config schedules pass input`; `queue full is logged`; `stop stops all`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): clock`.

---

### Task 18: Executor — one run end to end

**Files:** Create `packages/runtime/src/core/execute.mjs`; Test `packages/runtime/test/execute.test.mjs`

**Interfaces:**
- Consumes: Tasks 5–7, 10–17.
- Produces: `createExecutor({ agent, config, brains, bench, store, recall, events, log }) → execute(run, ctl)`:
  - `emit(e)` = `ctl.emit(events.append(run.id, { ...e, runId: run.id }))`.
  - `benchDir` = `run.chatId ? bench.forChat(run.chatId) : bench.forJob(run.id)`.
  - Gates per run: `createGates({ ...config.gates, bench, signoff: async ({ tool, args }) => { emit({ type: 'signoff', tool, args }); return ctl.waitFor({ kind: 'signoff', question: 'Sign off ' + tool + '?', payload: { tool, args } }); } })`.
  - `createCaps(config.caps, { restore: run.caps })`, `createJournal(store, run.id)`, `createCompactor({ brains, fastSpec: agent.meta.brains.fast, maxResultChars: config.compact.maxResultChars, emit })`.
  - `kind 'auto'` ⇒ `triage` ⇒ dispatch; `none` ⇒ `done` `{ answer: "I can't do that yet: <reason>" }` + `emit answer`.
  - `kind 'chat'` (or triage `chat`): maker call (no schema, no tools, key `chat`) with `chatPrompt({ turns: recall.turns(chatId), memories: recall.search(text), text })`; `addTurn` user + assistant; `remember({ scope: 'chat:' + chatId, text: 'User: …\nAssistant: …' })`; `emit answer`; `done` `{ answer }`.
  - `kind 'skill'`: `tools = skill.tools.map(n => agent.tools.get(n))`; `runCycle` with `task = run.input.text`, `session = run.session`; chat runs also record turns.
  - `kind 'workflow'`: `runWorkflow` with `waitFor: (q) => ctl.waitFor(q)`.
  - After `done`/`failed`: `bench.remove(benchDir)` for job benches unless `config.bench.keepJobs`; chat benches stay.

- [x] **Step 1: Failing tests** (mockBrain + hello-agent fixture): `auto routes chat and records turns`; `auto routes to greeter skill and answers`; `skill run sees only its listed tools` (maker requests `write-note` in greeter ⇒ unknown-tool result); `no match answers can't-do`; `brain_auth failure fails run with that code`; `signoff emits event and waits`; `job bench removed after done; chat bench kept`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): executor`.

---

### Task 19: HTTP server, pulse, chat UI

**Files:** Create `packages/runtime/src/http/{server,pulse}.mjs`, `src/chat/index.html`; Test `packages/runtime/test/http.test.mjs`

**Interfaces:**
- Consumes: Runs, event log (11), Recall (16), Agent.
- Produces: `createPulse({ events }) → { send(event), handler(req, res) }` per Appendix C.4 (headers `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `Connection: keep-alive`; filter by `runId`/`chatId` (the pulse keeps a `runId → chatId` map from `run` events); replay stored events for `runId`; heartbeat 15 s; cleanup on `close`). `createServer({ agent, runs, pulse, recall }) → express app` with routes exactly Appendix C.2; chat UI per Appendix C.7.

- [x] **Step 1: Failing tests** (`app.listen(0)` + `fetch`): every route's status/body; `400 invalid_body` without text; `404 unknown_workflow`; `400 invalid_input` with zod message; `429 queue_full` (Review Focus 5); `409 not_waiting`; `signoff resolves a waiting run`; `pulse streams events filtered by runId and replays stored ones`; `GET /chat returns the UI`; `chat UI never uses innerHTML` (`!html.includes('innerHTML')`).
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): http api, pulse, chat ui`.

---

### Task 20: MCP endpoint

**Files:** Create `packages/runtime/src/http/mcp.mjs`; Test `packages/runtime/test/mcp.test.mjs`

**Interfaces:**
- Produces: `mountMcp(app, { agent, runs })` at `/mcp` with `McpServer` + `StreamableHTTPServerTransport` (stateless: new server and transport per request, `sessionIdGenerator: undefined`). Tools:
  - `ask` `{ text: string, chatId?: string }` ⇒ submit `auto`; poll `runs.get` every 500 ms (max 15 min) until `done|failed|paused|waiting`; return text: the answer, or `Waiting (<kind>): <question> — call "answer" with runId <id>`, or `Failed: <code> <message>`.
  - one tool per `onRequest` workflow (name = workflow name, input = `meta.inputSchema`) ⇒ submit workflow, same waiting.
  - `run_status` `{ runId }` ⇒ Run JSON.
  - `answer` `{ runId, value }` ⇒ `runs.answer` then wait as above (sign-off values `"signed"`/`"denied"`).

- [x] **Step 1: Failing tests** with the SDK `Client` + `StreamableHTTPClientTransport`: `lists ask, run_status, answer and workflow tools`; `ask returns answer` (mockBrain); `workflow waiting on signoff returns runId; answer "signed" completes`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): mcp endpoint`.

---

### Task 21: `start()` and hello-agent end to end

**Files:** Create `packages/runtime/src/{start,internal}.mjs`; `examples/hello-agent/**` exactly per Appendix C.6 plus `package.json` (deps `@pipeotter/runtime@0.1.0`, devDeps `@pipeotter/testing@0.1.0`), `test/mock-script.json`, `test/e2e.test.mjs`

**Interfaces:**
- Produces: `start({ dir = process.cwd(), config: override = {}, drivers, listen = true, env = process.env } = {}) → Promise<{ url, app, runs, agent, stop() }>`:
  1. `loadAgent(dir)`; `validateAgent` not ok ⇒ throw `AgentInvalid(problems)` (message = problems joined by `\n`).
  2. `config = resolveConfig(deepMerge(agent.config, override), env)`; `benchDir`/`storePath` resolved against `dir`.
  3. Drivers: `drivers` if given; else `env.PIPEOTTER_MOCK_BRAIN` ⇒ `[mockBrain(JSON.parse(read file))]` (dynamic import of `@pipeotter/testing`); else dynamic import `@pipeotter/brain-claude-code` ⇒ `[createClaudeCodeBrain()]` (missing package ⇒ `AgentInvalid(['brain driver package @pipeotter/brain-claude-code is not installed'])`).
  4. `openStore`, `createBench`, `createBrains`, `createRecall`, `createEventLog`, `createExecutor`, `createRuns` + `resumeAll()`, `createClock().start()`, `createPulse`; `runs.on('update', run => pulse.send({ type: 'run', runId: run.id, chatId: run.chatId, status: run.status, waiting: run.waiting, error: run.error }))`; `ctl.emit` ⇒ `pulse.send`.
  5. `createServer` + `mountMcp`; `listen` ⇒ `app.listen(config.port, config.host)` (port `0` allowed), `url = http://<host>:<actual port>`.
  6. Every 10 min `bench.sweepChats({ idleMs: config.bench.chatIdleMs })`.
  7. `stop()` closes server, clock, timers, store.
  `index.mjs` exports the real `start`. `internal.mjs` exports `loadAgent, validateAgent, resolveConfig, openStore, createBrains` (and `installSkill, scaffoldToolFromScript` after Task 22).

- [x] **Step 1: Failing e2e tests** (`env: { PIPEOTTER_MOCK_BRAIN: <path to test/mock-script.json> }`, `config: { port: 0, bench: { keepJobs: true } }`, temp copy of the example): `chat question answered via POST /api/requests`; `"Please greet Asha" → greeter skill → answer mentions Asha`; `POST /api/workflows/note-day waits for signoff; POST signoff signed → done and note.txt written in the job bench`; `invalid agent refuses to start listing the problem`; `restart resumes a waiting run` (stop while waiting, start again on the same dir, sign off, run reaches `done`, `write-note` wrote exactly one file) (Review Focus 4).
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): start and hello-agent example`.

---

### Task 22: Skill install

**Files:** Create `packages/runtime/src/skills-install.mjs`; Test `packages/runtime/test/skills-install.test.mjs`

**Interfaces:**
- Produces:
  - `installSkill({ agentDir, source }) → Promise<{ name, path, instructionOnly, scripts }>`: `source` is a local directory or a git URL (`git clone --depth 1 <url> <tmp>` via `execFile`; if the clone root has no `SKILL.md` but exactly one `*/SKILL.md`, use that folder). Missing `name`/`description` ⇒ throw `Error('not a skill: SKILL.md with name and description required')`. Target `skills/<name>` exists ⇒ throw `Error('skill "<name>" is already installed')`. Recursive copy without following symlinks (symlinks skipped). Never executes anything. `instructionOnly = scripts.length === 0`.
  - `scaffoldToolFromScript({ agentDir, skillName, script }) → Promise<{ toolName, toolDir }>`: `toolName = <skillName>-<basename without extension>`, lowercased, invalid chars → `-`, truncated to 64; copies the script into `tools/<toolName>/`; writes `tool.mjs`:
    ```js
    // REVIEW REQUIRED: generated from skill script <script>. Check what it does,
    // tighten the input schema, and confirm `reversible` before using.
    import { fileURLToPath } from 'node:url';
    import { defineTool, z } from '@pipeotter/runtime';
    export default defineTool({
      name: '<toolName>',
      description: 'Runs <script> from skill <skillName>. Review before use.',
      inputSchema: z.object({ args: z.array(z.string()).default([]) }),
      reversible: false,
      async run({ args, sh }) {
        const file = fileURLToPath(new URL('./<file>', import.meta.url));
        const r = await sh('<interpreter>', [file, ...args.args]);
        if (r.code !== 0) throw new Error(r.stderr || 'script failed');
        return { stdout: r.stdout };
      },
    });
    ```
    `<interpreter>`: `.py` → `python3`, `.sh` → `bash`, `.js`/`.mjs` → `node`, else `bash`.

- [x] **Step 1: Failing tests:** `installs instruction-only skill`; `reports scripts without running them` (a script that would create a marker file; marker absent after install); `refuses duplicate`; `rejects folder without SKILL.md`; `scaffolded tool loads, is irreversible, and the agent still validates`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(runtime): skill install`.

---

### Task 23: `pipeotter` CLI

**Files:** Create `packages/cli/bin/pipeotter.mjs` (shebang `#!/usr/bin/env -S node --disable-warning=ExperimentalWarning`), `packages/cli/src/commands/{start,dev,validate,doctor,new,skill,run,trial}.mjs`, `packages/cli/src/templates/{tool.mjs.tpl,SKILL.md.tpl,workflow.mjs.tpl}`; Test `packages/cli/test/cli.test.mjs`

**Interfaces:**
- Consumes: `start`, internals, `runTrials` (Task 24 — implement `trial` last within this task or stub it until Task 24).
- Produces (commander; global `--dir <path>` default cwd; exit 0 ok, 1 problem, 2 usage):
  - `pipeotter start` — `start({ dir })`; prints `Pipeotter agent "<name>" listening on <url>`; SIGINT/SIGTERM ⇒ `stop()`.
  - `pipeotter dev` — child `node --watch-path=<dir>/tools --watch-path=<dir>/skills --watch-path=<dir>/workflows --watch-path=<dir>/AGENT.md <bin> start --dir <dir>` with inherited stdio.
  - `pipeotter validate` — `✓ <name> is valid (<n> tools, <n> skills, <n> workflows)` or `✗ <name> has problems:` + one per line; exit 1 on problems.
  - `pipeotter doctor` — one `✓`/`✗` line each: Node ≥ 22; `claude --version` runs; `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` set; agent validates. Exit 1 on any `✗`.
  - `pipeotter new tool|skill|workflow <name>` — writes the template (tool template has `reversible: false` and a comment explaining it); refuses existing.
  - `pipeotter skill install <source> [--convert | --no-convert]` — prints the result; with scripts and no flag, asks `Convert N script(s) to tools for review? (y/N)` on a TTY (non-TTY ⇒ no).
  - `pipeotter run <workflow> [--input <file.json>] [--yes]` — `start({ dir, listen: false })`, submit the workflow, print pulse events as compact lines on stderr; sign-off: `--yes` ⇒ `'signed'`; TTY ⇒ prompt `Sign off <tool> <args>? (y/N)`; non-TTY ⇒ `'denied'`. Print final output JSON on stdout; exit 0 when `done`, 1 otherwise.
  - `pipeotter trial` — `runTrials`; prints results; exit 1 on any failure.

- [x] **Step 1: Failing tests** (spawn `node packages/cli/bin/pipeotter.mjs` against temp copies of hello-agent with `PIPEOTTER_MOCK_BRAIN`): `validate exits 0 on hello-agent, 1 on broken with problem text`; `new tool creates a file that validates`; `run note-day --yes writes note and prints title`; `run without --yes in non-TTY denies and exits 1`; `doctor reports missing token`; `skill install --no-convert lists scripts`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(cli): pipeotter command`.

---

### Task 24: Trials runner

**Files:** Create `packages/testing/src/trials.mjs`; Test `packages/testing/test/trials.test.mjs`

**Interfaces:**
- Produces: `defineTrial({ name, request?, workflow?, input?, expect, timeoutMs = 300000 })` (exactly one of `request` / `workflow`); `runTrials({ dir, start, env }) → Promise<{ passed, failed, results: [{ name, ok, message, runId, costUsd }] }>`: starts the agent (`listen: false`), runs each `trials/*.trial.mjs` sequentially; `expect(output, run)` returning `true` ⇒ pass; a string ⇒ fail with it; `false` ⇒ fail `expectation returned false`; throw ⇒ fail with the error message; run left `waiting` ⇒ fail `run is waiting for <kind>`.

- [x] **Step 1: Failing tests:** `passing and failing trials reported`; `string return becomes message`; `waiting run fails clearly`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(testing): trials runner`.

---

### Task 25: create-pipeotter

**Files:** Create `packages/create-agent/bin/create.mjs`, `packages/create-agent/template/**` (`AGENT.md`, `agent.config.mjs`, `package.json`, `tools/hello/tool.mjs`, `skills/helper/SKILL.md`, `workflows/daily-note/workflow.mjs`, `trials/basic.trial.mjs`, `Dockerfile`, `docker-compose.yml`, `gitignore` (renamed to `.gitignore` on copy), `README.md`); Test `packages/create-agent/test/create.test.mjs`

**Interfaces:**
- Produces: `create-pipeotter <name>` (also `npm create pipeotter <name>`): name matches the tool-name regex; target must not exist or be empty; copies the template replacing `{{name}}` and `{{version}}` (`0.1.0`); prints
  ```
  Created <name>.
  Next:
    cd <name>
    npm install
    npx pipeotter doctor
    npx pipeotter dev
  ```
  Template `package.json`: deps `@pipeotter/runtime`, `@pipeotter/brain-claude-code`, `pipeotter`; devDeps `@pipeotter/testing`; scripts `dev`, `start`, `validate`, `trial`. `Dockerfile`/`docker-compose.yml` per Appendix C.9. README explains the four folders and the safety rules in plain words.

- [x] **Step 1: Failing tests:** `creates a project that passes validateAgent`; `substitutes name in AGENT.md and package.json`; `refuses non-empty dir`; `rejects invalid name`; `.gitignore present and contains bench/`.
- [x] **Step 2–4:** FAIL → implement → PASS. **Step 5: Commit** `feat(create-agent): project scaffolder`.

---

### Task 26: Base Docker image and container smoke test

**Files:** Create `docker/Dockerfile.base` (Appendix C.9), `docker/smoke.sh`, `examples/hello-agent/Dockerfile` (`FROM pipeotter-base:dev`)

**Interfaces:**
- Produces: image `pipeotter-base:dev`: Node 22, `claude` CLI 2.1.339, Playwright Chromium, packages linked (`pipeotter` on PATH), `WORKDIR /agent`, `CMD ["pipeotter","start"]`, ports 3000 and 8080.

- [x] **Step 1: Write** `docker/smoke.sh` (`set -euo pipefail`; `trap 'docker rm -f pipeotter-smoke >/dev/null 2>&1 || true' EXIT`): build `pipeotter-base:dev`; build hello-agent image; `docker run -d --name pipeotter-smoke -p 3999:3000 -e PIPEOTTER_HOST=0.0.0.0 -e PIPEOTTER_MOCK_BRAIN=/agent/test/mock-script.json <image>`; poll `curl -fsS localhost:3999/api/agent` up to 30 s; assert `"name":"hello-agent"`; `POST /api/requests` `{"text":"Please greet Asha"}`; poll `GET /api/runs/<id>` until `done` (30 s); print `smoke ok`.
- [x] **Step 2: Run** `bash docker/smoke.sh` → FAIL (no Dockerfile).
- [x] **Step 3: Implement** the Dockerfiles.
- [x] **Step 4: Run** → `smoke ok`, exit 0.
- [x] **Step 5: Commit** `feat: base docker image and smoke test`.

---

## Final verification

- [x] `npm test` → all pass; only `*.live.test.mjs` excluded.
- [ ] With a Claude login: `npm run test:live` → pass.
- [x] `node packages/cli/bin/pipeotter.mjs validate --dir examples/hello-agent` → `✓`.
- [ ] Manual: `PIPEOTTER_MOCK_BRAIN=examples/hello-agent/test/mock-script.json node packages/cli/bin/pipeotter.mjs start --dir examples/hello-agent`; open `http://127.0.0.1:3000/chat`; send "Please greet Asha": the Live panel shows thinking, plan, tool call, result, cost and the answer.
- [ ] Manual with a real login (no `PIPEOTTER_MOCK_BRAIN`): same request works end to end.
- [x] `bash docker/smoke.sh` → `smoke ok`.

## Out of scope (follow-up plans)

- Website generator agent (spec §8), built with `npm create pipeotter` after this plan.
- `pipeotter-brain-gemini-cli`, `pipeotter-brain-opencode`, backup brains, container bench, native function calling.
