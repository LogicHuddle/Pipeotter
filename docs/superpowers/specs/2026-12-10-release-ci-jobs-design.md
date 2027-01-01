# Pipeotter: public release, CI, and job history — design

**Status:** agreed in conversation on 2026-12-10. **Branch:** `feat/release-ci-jobs`
(from `main`, which includes the chat redesign).

> **Updated 2027-01-01:** the project was renamed, and releases now start from a GitHub release and
> use npm trusted publishing instead of a pushed tag and `NPM_TOKEN`. See `docs/releasing.md`.

## Intent

Pipeotter v1 works locally, but three things stop it being a product:

1. **Nobody outside LogicHuddle can create an agent.** The packages are set to publish to
   GitHub Packages from a private repo, nothing ever publishes, and the agent template's
   Dockerfile starts from an image nobody can pull.
2. **Nothing checks a pull request.** There is no CI; a PR that breaks tests can be merged.
3. **Scheduled jobs leave no trace you can find.** The chat page skips runs without a chat,
   job folders are deleted the moment a job ends, and a scheduled job that reaches an
   irreversible tool waits for a sign-off nobody can give.

The owner wants anyone on the internet to be able to run
`npm create pipeotter my-agent` and get a working agent, every PR tested, and
a place in the agent to see what every job did, its output, and a download.

## Goals

- Publish the five packages publicly to **npmjs.com** under `@pipeotter`, licensed
  **Apache-2.0**, from a tag-triggered GitHub Actions release that publishes nothing unless
  the tests pass.
- Publish the base image publicly to **`ghcr.io/logichuddle/pipeotter-base`**, tagged with the
  version and `latest`, from the same release.
- Run the tests on every PR to `main` and every push to `main`.
- Show every non-chat run (scheduled, API, terminal, MCP workflow tool) in a **Jobs** section
  of the chat page: when, what, status, cost, time, steps, output, files, download.
- Keep job and chat files for **30 days** (configurable) instead of deleting them.
- Let a schedule **pre-approve** irreversible tools so unattended jobs never stall at 3 a.m.

## Non-goals

- Live Claude tests in CI (they need a real login; they stay `npm run test:live`, run by hand).
- Accounts, logins or multi-user access on the agent's page (still localhost-only by default).
- Notifications (email/Slack) when a job finishes or needs sign-off. Possible later.
- Creating or editing schedules from the page. Schedules stay in `agent.config.mjs`.

## Anti-goals (failure even if it "works")

- Pre-approval leaking into chat or manual runs: those must always still ask.
- Pre-approval overriding lockdown.
- A tool added to a workflow later being silently pre-approved, unless the schedule says
  `'all'`.
- Publishing a release whose tests failed, or whose package versions disagree.
- Pipeotter running a file the AI wrote.

## Decisions

### Publishing

- **Registry:** npmjs.com, public, scope `@pipeotter`. `publishConfig` becomes
  `{ "access": "public" }` (the registry URL is removed). The CLI
  package is plain `pipeotter`, with bin `pipeotter`.
- **Licence:** Apache-2.0. Root `LICENSE` file with the full text, `NOTICE` with
  `Pipeotter — Copyright 2026 LogicHuddle`, and `"license": "Apache-2.0"` in every package.json,
  the template's included.
- **Versions:** all five packages share one version. Internal dependencies are pinned to
  that exact version. A script `npm run release:version <x.y.z>` sets it everywhere: package
  versions, internal dependency versions, the create-agent `{{version}}` default, and the
  template Dockerfile's `FROM` tag.
- **Release trigger:** pushing tag `v<x.y.z>`. The release workflow fails unless the tag
  equals every package's version.
- **Order:** test → publish packages (runtime, testing, brain-claude-code, cli,
  create-agent) with `npm publish --provenance --access public` → build and push the image.
- **Image:** `ghcr.io/logichuddle/pipeotter-base:<x.y.z>` and `:latest`, built from
  `docker/Dockerfile.base` by the release workflow with the built-in `GITHUB_TOKEN`.
- **The owner's one-time setup:** create the `logichuddle` org on npmjs.com; add repo secret
  `NPM_TOKEN` (an automation token); after the first image push, set the ghcr package to
  public.
- **README:** a "Create your first agent" section for outsiders: Node 22, a Claude login,
  `npm create pipeotter`, `npx pipeotter doctor`, `npx pipeotter dev`.

### CI

- `.github/workflows/ci.yml` on `pull_request` to `main` and `push` to `main`:
  Node 22, `npm ci`, `npm test`, `pipeotter validate` on hello-agent, scaffold a fresh agent with
  create-pipeotter and validate it, then `bash docker/smoke.sh`.
- Merge protection ("require CI to pass") is a GitHub setting; Claude sets it only with the
  owner's explicit permission at that time.

### Job history

- **Runs record where they came from.** New run columns `source`
  (`chat | api | cli | mcp | schedule`) and `schedule` (the schedule's name, or null).
- **The run API returns usage and files:** each run gets
  `usage: { costUsd, tokens, steps, elapsedMs }`, `source`, `schedule`, and `folder`
  (bench-relative path). New routes: `GET /api/runs/:id/files` (relative paths and sizes)
  and `GET /api/runs/:id/download` (archive of the run's folder).
- **Every AI call counts.** Triage and summary (fast) calls are charged to the run's caps
  and its stored usage.
- **Jobs in the page:** a "Jobs" section in the sidebar lists non-chat runs, newest first,
  with status pill, workflow name, schedule name, start time, cost. Selecting one shows the
  same "What Pipeotter did" card the chat uses, the output, the file list and a Download button.
  A job waiting for sign-off shows the sign-off card there.
- **`pipeotter runs`** prints the same list in the terminal, with a total line;
  `pipeotter runs <id>` shows one run's steps, output and folder.

### Retention

- Job folders are no longer removed when a run ends. `bench.keepDays` (default **30**)
  replaces `keepJobs` and `chatIdleMs`: the sweeper removes job and chat folders whose last
  activity is older than that. Run records in `pipeotter.db` are kept.
- Download of a deleted folder answers `410 files_expired`.

### Pre-approval for scheduled runs

- Config: `schedules: [{ name, workflow, cron, input?, preapprove?: string[] | 'all' }]`.
- When a run's `source` is `schedule` and the gate would ask for sign-off for tool T, it is
  approved without asking if the schedule's `preapprove` is `'all'` or contains T.
  It is recorded as a `signoff` event with `preapproved: true` and the schedule name, so the
  job history shows "write-note: pre-approved by schedule daily-note".
- Order is unchanged: input → bench → **lockdown** → policies → sign-off. Lockdown still
  denies; a `deny` policy still denies.
- Chat, API, CLI and MCP runs ignore `preapprove`.
- Validation: each listed tool must be in the workflow's `meta.tools` and be irreversible or
  have a `signoff` policy, otherwise `schedule "<n>": preapprove lists "<t>" which never asks`
  or `… which the workflow does not use`.
- Workflow-level `meta.trigger.schedule` gets no pre-approval (no place to state it);
  `pipeotter validate` warns: `workflow "<w>" is scheduled without pre-approval; irreversible
  steps will wait for sign-off`.

### Script safety (the remaining gap)

The AI cannot run commands (tools off), `build()` can write only inside the bench and never
execute, and Pipeotter never runs files the AI wrote. The only way a written file runs is a tool
the author writes that executes bench files. `SAFETY.md` gets a rule saying tools must not
execute files from the bench, and `pipeotter validate` warns when a pre-approved tool's source
calls `sh(`.

### Waiting runs do not block the queue

Today `waiting` runs count toward `runs.concurrency`, so two jobs waiting for a sign-off
block every other run. Waiting runs stop counting; when answered they resume even if that
briefly exceeds concurrency.

## Approaches considered

- **Pre-approval: per schedule list with `'all'` shortcut (chosen)** vs. per schedule
  everything (silently covers tools added later) vs. a workflow flag (would also apply in
  chat).
- **Image: publish to ghcr (chosen)** vs. no image with a self-installing template Dockerfile
  (slower user builds) vs. Docker Hub (extra account, rate limits).
- **Registry: npmjs (chosen)**, because GitHub Packages always needs a token to install.
- **Licence: Apache-2.0 (chosen)** over MIT (no patent grant) and a source-available licence
  (puts companies off).

## Left to the builder

Archive format for download (`.tar.gz` via Node's zlib with a minimal tar writer, or one small
dependency with a note); exact sidebar styling, within the existing design; how the CI
scaffold step resolves local packages (e.g. scaffolding inside the workspace).
