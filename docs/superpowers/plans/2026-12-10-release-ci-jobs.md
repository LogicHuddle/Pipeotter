# Public release, CI and job history — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking. Commit **and push** after every task (`git push origin feat/release-ci-jobs`).

**Goal:** Make Pipeotter installable by anyone from npm, test every PR, and give every non-chat run (especially scheduled ones) a visible history with output, files, download and unattended pre-approval.

**Architecture:** Packaging/CI is metadata plus two GitHub Actions workflows and two small scripts. Job history extends the existing runs store (migration 2), the run API, the bench sweeper, the executor's sign-off handler and the chat page; nothing in the cycle or gates order changes.

**Tech Stack:** Node ≥ 22 ESM `.mjs`, `node:test`, `node:sqlite`, `node:zlib`, express v5, GitHub Actions, npmjs.com, ghcr.io.

**Spec:** `docs/superpowers/specs/2026-12-10-release-ci-jobs-design.md` (read it first). Base design: `docs/superpowers/specs/2026-12-08-pipeotter-design.md`.

## Global Constraints

- Branch `feat/release-ci-jobs`; PR targets `main`. Never push to `main`, never force-push.
- Everything from the v1 plan's Global Constraints still holds (ESM, no build, no TypeScript, naming guard, denials as values, only `'signed'` permits).
- No new runtime dependencies. The archive is written with `node:zlib` and a minimal tar writer.
- Licence `Apache-2.0` everywhere; copyright line `Pipeotter — Copyright 2026 LogicHuddle`.
- npm: public, scope `@pipeotter`, `publishConfig: { "access": "public" }`, no registry URL. All five packages share one version; internal deps pinned to it exactly.
- Image: `ghcr.io/logichuddle/pipeotter-base:<version>` and `:latest`.
- Retention default `bench.keepDays: 30`. `keepJobs` and `chatIdleMs` are removed.
- Run `source` values exactly: `chat | api | cli | mcp | schedule`.
- `preapprove` applies **only** when `source === 'schedule'`; lockdown and `deny` policies still win.
- Never put tokens in the repo or logs. CI never needs a Claude login.

## Review Focus

1. **Lockdown on while a schedule pre-approves `write-note`** → still denied with `lockdown`. Test in Task 8.
2. **The same workflow started from chat or the API** → still asks for sign-off even though a schedule pre-approves it. Test in Task 8.
3. **Upgrading an existing `pipeotter.db` (user_version 1)** → migrates to 2 with old runs intact, `source` defaulting to `chat` when `chat_id` is set else `api`. Test in Task 4.
4. **Two jobs waiting for sign-off with concurrency 2** → a new chat run still starts. Test in Task 4.
5. **Download of a folder containing a symlink pointing outside the bench, or of an expired folder** → symlink skipped; expired answers `410 files_expired`. Tests in Task 7.

---

## File Structure

```
LICENSE, NOTICE                                   Task 1
scripts/set-version.mjs                           Task 1   (npm run release:version)
scripts/check-tag.mjs                             Task 3
scripts/ci-scaffold-check.sh                      Task 2
.github/workflows/ci.yml                          Task 2
.github/workflows/release.yml                     Task 3
test/release.test.mjs                             Tasks 1–3 (repo metadata checks)
packages/runtime/src/store/db.mjs                 Task 4   (migration 2)
packages/runtime/src/store/runs.mjs               Task 4
packages/runtime/src/core/triage.mjs, compact.mjs, execute.mjs   Tasks 5, 6, 8
packages/runtime/src/bench/local.mjs              Task 6
packages/runtime/src/bench/archive.mjs            Task 7   (new)
packages/runtime/src/http/server.mjs, mcp.mjs     Tasks 4, 7
packages/runtime/src/core/clock.mjs               Task 8
packages/runtime/src/loader/validate.mjs          Task 8
packages/runtime/src/config.mjs, start.mjs        Tasks 6, 8
packages/runtime/src/chat/index.html              Task 9
packages/cli/src/commands/runs.mjs                Task 10  (new)
SAFETY.md, README.md                              Tasks 2, 8
```

---

### Task 1: Licence, npm metadata, version script

**Files:**
- Create: `LICENSE` (full Apache-2.0 text), `NOTICE`, and a copy of both in each `packages/*/` (npm only packs files inside the package folder), `scripts/set-version.mjs`, `test/release.test.mjs`
- Modify: root `package.json` (script `"release:version": "node scripts/set-version.mjs"`, `"license": "Apache-2.0"`), every `packages/*/package.json`, `packages/create-agent/template/package.json`, `examples/hello-agent/package.json`

**Interfaces:**
- Produces: `setVersion(rootDir: string, version: string) → Promise<string[]>` (exported from `scripts/set-version.mjs`; returns changed file paths). Sets: each package `version`; every `@pipeotter/*` entry in `dependencies`/`devDependencies` of packages, template and example to the exact version; `VERSION` constant in `packages/create-agent/bin/create.mjs`; the `FROM ghcr.io/logichuddle/pipeotter-base:<v>` line in `packages/create-agent/template/Dockerfile`. Rejects versions not matching `/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/` with `Error('invalid version "<v>"')`. CLI: `node scripts/set-version.mjs <v>` prints each changed file.

- [ ] **Step 1: Write failing tests** in `test/release.test.mjs`:
  - `every package is Apache-2.0 and public on npm` — for the five packages: `license === 'Apache-2.0'`, `deepEqual(publishConfig, { access: 'public' })`, `repository.url === 'git+https://github.com/LogicHuddle/Pipeotter.git'`, `repository.directory === 'packages/<dir>'`, `files` includes `src` (or `bin`/`template`/`hooks` as each needs).
  - `LICENSE is Apache-2.0 and NOTICE names LogicHuddle` — `LICENSE` contains `Apache License` and `Version 2.0, January 2004`; `NOTICE` contains `Copyright 2026 LogicHuddle`. Each `packages/*/LICENSE` is byte-identical to the root one.
  - `versions agree everywhere` — all five versions equal; every internal dep equals it; `create.mjs` `VERSION` equals it; template Dockerfile `FROM` tag equals it.
  - `setVersion rewrites every location` — on a temp copy of the repo's package files, `setVersion(tmp, '1.2.3')` then the agreement check passes with `1.2.3`.
  - `setVersion rejects bad versions` — `'v1'`, `'1.2'` → rejects `/invalid version/`.
- [ ] **Step 2: Run** `node --test test/release.test.mjs` → FAIL.
- [ ] **Step 3: Implement** the files and metadata (JSON rewritten with 2-space indent and trailing newline).
- [ ] **Step 4: Run** `node --test test/release.test.mjs && npm test` → PASS.
- [ ] **Step 5: Commit and push** `chore: Apache-2.0 licence, public npm metadata, version script`.

---

### Task 2: CI on pull requests and main

**Files:**
- Create: `.github/workflows/ci.yml`, `scripts/ci-scaffold-check.sh`
- Modify: `README.md` (section "Create your first agent"), `test/release.test.mjs`

**Interfaces:**
- Produces: workflow name `CI`, job id `test`, so branch protection can require check `CI / test`.

- [ ] **Step 1: Failing tests** (plain text assertions on the YAML; no YAML dependency):
  - `ci runs on PRs and pushes to main` — file contains `pull_request:` and `push:` each with `branches: [main]`, `node-version: 22`, `npm ci`, `npm test`, `pipeotter.mjs validate --dir examples/hello-agent`, `bash scripts/ci-scaffold-check.sh`, `bash docker/smoke.sh`.
  - `ci never references a Claude token` — no `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY`.
  - `README explains creating an agent` — contains `npm create pipeotter`, `npx pipeotter doctor`, `npx pipeotter dev`, `Node 22`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** `ci.yml`: `ubuntu-latest`, `actions/checkout@v4`, `actions/setup-node@v4` (node 22, cache npm), then the steps above; `permissions: contents: read`; `concurrency` group per ref with cancel-in-progress. `ci-scaffold-check.sh` (`set -euo pipefail`): run `node packages/create-agent/bin/create.mjs ci-check-agent` inside `examples/` (so workspace `node_modules` resolves `@pipeotter/*`), then `node packages/cli/bin/pipeotter.mjs validate --dir examples/ci-check-agent`, and `trap` removes the folder. README section: prerequisites (Node 22, a Claude login: `claude` CLI logged in or `CLAUDE_CODE_OAUTH_TOKEN`), the three commands, the four folders, a link to `SAFETY.md`.
- [ ] **Step 4: Run** `npm test && bash scripts/ci-scaffold-check.sh` → PASS, prints `✓ ci-check-agent is valid`.
- [ ] **Step 5: Commit and push** `ci: test every pull request and push to main`.

---

### Task 3: Release workflow (npm + ghcr)

**Files:**
- Create: `.github/workflows/release.yml`, `scripts/check-tag.mjs`
- Modify: `docker/Dockerfile.base` (add `LABEL org.opencontainers.image.source="https://github.com/LogicHuddle/Pipeotter"` and `org.opencontainers.image.licenses="Apache-2.0"`), `test/release.test.mjs`

**Interfaces:**
- Produces: `checkTag(rootDir, tag: string) → { ok: true, version } | { ok: false, message }`; CLI exits 1 printing `message`. Messages: `tag "<t>" must look like v<x.y.z>`; `tag v<t> does not match <pkg> version <v>`.

- [ ] **Step 1: Failing tests:** `checkTag accepts the matching tag`; `checkTag rejects a mismatch naming the package`; `checkTag rejects tags without v`; `release workflow order` — `release.yml` triggers on `push: tags: ['v*']`, has jobs `test`, `publish-npm` (`needs: test`), `publish-image` (`needs: publish-npm`); publishes in order runtime, testing, brain-claude-code, cli, create-agent with `npm publish --provenance --access public --workspace`; uses `secrets.NPM_TOKEN` as `NODE_AUTH_TOKEN`; `permissions` include `id-token: write` and `packages: write`; image tags `ghcr.io/logichuddle/pipeotter-base:${version}` and `:latest`; logs in with `secrets.GITHUB_TOKEN`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.** `test` job = same steps as CI plus `node scripts/check-tag.mjs "$GITHUB_REF_NAME"`. `publish-npm`: setup-node with `registry-url: https://registry.npmjs.org`. `publish-image`: `docker/login-action@v3`, `docker/build-push-action@v6` with `file: docker/Dockerfile.base`, `context: .`, `push: true`.
- [ ] **Step 4: Run** `node --test test/release.test.mjs` → PASS.
- [ ] **Step 5: Commit and push** `ci: tag-triggered release to npm and ghcr`.

---

### Task 4: Runs know their source; usage and folder in the API; waiting runs free their slot

**Files:**
- Modify: `packages/runtime/src/store/db.mjs`, `store/runs.mjs`, `http/server.mjs`, `http/mcp.mjs`, `start.mjs` (clock submit), `packages/cli/src/commands/run.mjs`
- Test: `packages/runtime/test/runs.test.mjs`, `test/http.test.mjs`, new `test/db-migrate.test.mjs`

**Interfaces:**
- Produces:
  - Migration 2 (`user_version = 2`): `ALTER TABLE runs ADD COLUMN source TEXT NOT NULL DEFAULT 'api'`, `ADD COLUMN schedule TEXT`, then `UPDATE runs SET source = 'chat' WHERE chat_id IS NOT NULL`.
  - `runs.submit({ kind, name = null, input = {}, chatId = null, source, schedule = null })`; `source` required, one of the five values, else `TypeError('invalid source')`.
  - API Run gains `source`, `schedule`, `usage: { costUsd, tokens, steps, elapsedMs }` (from the stored caps snapshot: `costUsd`, `tokens`, `iterations`, `elapsedMs`; zeros when null), `folder` (`chats/<chatId>` or `jobs/<id>`).
  - `runs.list({ limit = 50, source })` — `source` may be a string or `'jobs'` meaning `source != 'chat'`.
  - `GET /api/runs?source=jobs&limit=n`.
  - Concurrency counts only `running`; `answer()` resumes a waiting run regardless of the limit.
  - Callers: `/api/requests` → `chat` when the page sent a `chatId`, else `api`; `/api/workflows/:name` → `api`; MCP `ask` → `mcp`, MCP workflow tools → `mcp`; `pipeotter run` → `cli`; clock → `schedule` (schedule name set in Task 8; pass `null` for now).

- [ ] **Step 1: Failing tests:** `migrates a v1 database keeping runs` (create v1 schema via `MIGRATION_1` only with two rows, one with `chat_id`; reopen with `openStore`; `user_version === 2`; sources `['chat','api']`) (Review Focus 3); `submit requires a valid source`; `api run has usage, folder, source`; `list source=jobs excludes chat runs`; `waiting runs do not block new runs` (concurrency 2, two runs `waitFor`, a third starts `running`) (Review Focus 4); `GET /api/runs?source=jobs`.
- [ ] **Step 2–4:** FAIL → implement → `npm test` PASS.
- [ ] **Step 5: Commit and push** `feat(runtime): run source, usage and folder; waiting runs free their slot`.

---

### Task 5: Every AI call is charged to the run

**Files:** Modify `packages/runtime/src/core/triage.mjs`, `core/compact.mjs`, `core/execute.mjs`; Test `test/triage.test.mjs`, `test/compact.test.mjs`, `test/execute.test.mjs`

**Interfaces:**
- Produces: `triage({ agent, text, brains, emit, charge = () => {} })` and `createCompactor({ …, charge = () => {} })` call `charge(result.usage)` after each successful brain call. In `execute.mjs`, `charge = (usage) => { caps.charge(usage); ctl.saveCaps(caps.snapshot()); emit({ type: 'cost', … }) }` (same `cost` event shape as the cycle). Fast calls do not `tick()` iterations.

- [ ] **Step 1: Failing tests:** `triage charges its usage`; `compactor charges summary usage`; `executor run usage includes triage cost` (mock fast reply usage `costUsd: 0.01`; stored `caps.costUsd >= 0.01`).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit and push** `fix(runtime): charge triage and summary calls to the run`.

---

### Task 6: Keep files for 30 days

**Files:** Modify `packages/runtime/src/config.mjs`, `bench/local.mjs`, `core/execute.mjs`, `start.mjs`, `loader/validate.mjs`; Test `test/bench.test.mjs`, `test/execute.test.mjs`, `test/config.test.mjs`, `test/validate.test.mjs`

**Interfaces:**
- Produces:
  - Config `bench: { keepDays: 30 }` (no `keepJobs`, no `chatIdleMs`).
  - `bench.forJob(runId)` also touches `<dir>/.active`. `bench.touch(dir)`.
  - `bench.sweep({ keepDays, now = Date.now() }) → Promise<string[]>` removes `jobs/*` and `chats/*` folders whose `.active` mtime is older than `keepDays * 86400000`; replaces `sweepChats`.
  - Executor no longer removes job folders; it `touch`es the run's folder when the run ends.
  - `start()` sweeps once at boot and every 6 hours.
  - `validateAgent` returns `{ ok, problems, warnings }`; warning `config: bench.keepJobs and bench.chatIdleMs are no longer used; use bench.keepDays` when either is present.

- [ ] **Step 1: Failing tests:** `job folder kept after done`; `sweep removes job and chat folders older than keepDays only`; `resolveConfig default keepDays 30`; `old keepJobs gives a warning, not a problem`.
- [ ] **Step 2–4:** FAIL → implement → PASS (update existing tests that expected removal).
- [ ] **Step 5: Commit and push** `feat(runtime): keep job and chat files for keepDays`.

---

### Task 7: Files and download API

**Files:** Create `packages/runtime/src/bench/archive.mjs`; Modify `http/server.mjs`; Test `test/archive.test.mjs`, `test/http.test.mjs`

**Interfaces:**
- Produces:
  - `listFiles(dir) → Promise<Array<{ path, size }>>` — regular files only, recursive, sorted, relative POSIX paths, skips `.active` and symlinks.
  - `tarGz(dir) → Promise<Buffer>` — ustar archive (512-byte headers, names ≤ 100 chars else `prefix` split; longer paths skipped and listed in a `SKIPPED.txt` entry), regular files only, symlinks skipped, gzipped with `zlib.gzipSync`.
  - `GET /api/runs/:id/files` → `200 { files }`; `GET /api/runs/:id/download` → `200` `application/gzip`, `Content-Disposition: attachment; filename="<name or kind>-<first 8 of id>.tar.gz"`. Unknown run `404 unknown_run`; folder missing `410 files_expired`.

- [ ] **Step 1: Failing tests:** `listFiles skips symlinks and .active` (symlink to `os.tmpdir()` inside the folder) (Review Focus 5); `tarGz round-trips` (extract with `tar -xzf` via `execFile` in a temp dir, compare contents); `files route lists a job's files`; `download returns gzip with attachment name`; `expired folder answers 410 files_expired` (Review Focus 5); `unknown run 404`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit and push** `feat(runtime): list and download a run's files`.

---

### Task 8: Schedule pre-approval and script-safety checks

**Files:** Modify `packages/runtime/src/core/clock.mjs`, `core/execute.mjs`, `loader/validate.mjs`, `start.mjs`, `SAFETY.md`; Test `test/clock.test.mjs`, `test/execute.test.mjs`, `test/validate.test.mjs`, `examples/hello-agent/test/e2e.test.mjs`

**Interfaces:**
- Consumes: `runs.submit({ …, source, schedule })` (Task 4).
- Produces:
  - Schedule entry `{ name, workflow, cron, input = {}, preapprove = [] }`, `preapprove: string[] | 'all'`. Clock submits `source: 'schedule', schedule: name` (workflow-level schedules use the workflow name as `schedule`, `preapprove: []`).
  - `createExecutor({ …, schedules })`: the sign-off handler, for `run.source === 'schedule'`, finds the schedule by `run.schedule`; if `preapprove === 'all'` or includes the tool, it emits `{ type: 'signoff', tool, args, preapproved: true, schedule }` and returns `'signed'` without waiting. Otherwise unchanged.
  - Validation problems (exact): `schedule "<n>": unknown workflow "<w>"`; `schedule "<n>": preapprove lists "<t>" which the workflow does not use`; `schedule "<n>": preapprove lists "<t>" which never asks`; `schedule "<n>": preapprove must be a list of tool names or "all"`.
  - Warnings (exact): `workflow "<w>" is scheduled without pre-approval; irreversible steps will wait for sign-off` (any scheduled workflow using an irreversible tool not pre-approved); `tool "<t>" is pre-approved and runs commands; make sure it never runs files from the bench` (pre-approved tool whose source file contains `sh(`).
  - `pipeotter validate` prints warnings as `! <warning>` after the ✓/✗ line; warnings never change the exit code.
  - `SAFETY.md` rule 7: tools must never execute files from the bench; pre-approval covers only the listed tools of scheduled runs; lockdown always wins.

- [ ] **Step 1: Failing tests:** `scheduled run with preapprove write-note does not wait and records preapproved`; `'all' pre-approves every irreversible tool`; `tool not listed still waits`; `lockdown beats preapprove` (Review Focus 1); `same workflow from chat/api still waits` (Review Focus 2); `clock submits source schedule with schedule name`; one test per validation problem and warning; e2e: `scheduled note-day with preapprove writes note.txt unattended` (fire the clock tick through an injected fake `Cron`).
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit and push** `feat(runtime): schedule pre-approval and script-safety warnings`.

---

### Task 9: Jobs in the chat page

**Files:** Modify `packages/runtime/src/chat/index.html`; Test `packages/runtime/test/http.test.mjs`

**Interfaces:**
- Consumes: `GET /api/runs?source=jobs`, run fields from Task 4, files/download from Task 7, `signoff` events with `preapproved` (Task 8).
- Produces (UI, using the existing design tokens and card components):
  - Sidebar section **Jobs** under Recents: up to 50 rows, newest first: status pill (Running / Needs sign-off / Needs input / Done / Failed / Paused), workflow name, schedule name if any (`⏱ daily-note`), relative start time, cost `$0.0000`. Refreshes on pulse `run` events whose run has no `chatId`.
  - Selecting a job shows a job view in the main area: title `<workflow> · <source>`, the "What Pipeotter did" card replayed from `/api/runs/:id`'s stored events (as the chat page already does), an **Output** block (`output.answer` as text, otherwise pretty JSON in a `<pre>`), a **Files** list from `/files` with sizes, a **Download** button linking to `/download` (hidden with "Files expired" on 410), and the sign-off/input card when waiting. A pre-approved sign-off row reads `SIGN-OFF  write-note — pre-approved by schedule <name>`.
  - All text via `textContent`; no `innerHTML`.

- [ ] **Step 1: Failing tests:** `chat page has a Jobs section` (HTML contains `id="jobs"` and fetches `/api/runs?source=jobs`); `chat page links download per run` (contains `/download`); `chat page never uses innerHTML`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Manual check:** start hello-agent with `PIPEOTTER_MOCK_BRAIN` and a `* * * * *` schedule with `preapprove: ['write-note']`; within a minute the job appears under Jobs as Done with `note.txt` in Files and a working Download.
- [ ] **Step 6: Commit and push** `feat(chat): jobs list with history, output, files and download`.

---

### Task 10: `pipeotter runs`

**Files:** Create `packages/cli/src/commands/runs.mjs`; Modify `packages/cli/src/index.mjs`; Test `packages/cli/test/cli.test.mjs`

**Interfaces:**
- Consumes: `openStore`, `createRuns` read access (via `@pipeotter/runtime/internal`), Task 4 fields.
- Produces: `pipeotter runs [--jobs] [--limit n] [--dir]` prints one line per run: `<time HH:MM:SS> <status padded 7> <name or kind padded 12> <$cost 4dp> <folder> <text or schedule>`, then `total  <n> runs  $<sum 4dp>`. `pipeotter runs <id>` prints status, source, schedule, usage, folder (and whether it still exists), output JSON, then each stored event as `<type> <tool|status> <$cost>` (skipping `thinking`). Unknown id → `✗ unknown run <id>`, exit 1. Reads `bench/pipeotter.db` directly; works while the agent is running (WAL).

- [ ] **Step 1: Failing tests:** `runs lists runs with a total line`; `runs --jobs hides chat runs`; `runs <id> shows output and steps`; `unknown id exits 1`.
- [ ] **Step 2–4:** FAIL → implement → PASS.
- [ ] **Step 5: Commit and push** `feat(cli): pipeotter runs`.

---

## Final verification

- [ ] `npm test` all pass; `bash scripts/ci-scaffold-check.sh`; `bash docker/smoke.sh` → `smoke ok`.
- [ ] Push the branch; open the PR to `main`; the `CI / test` check runs and passes on GitHub.
- [ ] Dry run of the release without publishing: `node scripts/check-tag.mjs v0.1.0` → ok; `npm publish --dry-run --workspace @pipeotter/runtime` lists `src/`, `LICENSE`.
- [ ] Tell the owner the one-time setup: npm org `logichuddle`, repo secret `NPM_TOKEN`, then `npm run release:version 0.1.0`, commit, tag `v0.1.0`, push the tag; after the image's first push, make the ghcr package public. Ask before enabling branch protection.
