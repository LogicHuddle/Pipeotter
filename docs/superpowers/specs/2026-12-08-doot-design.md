# Doot — Design

Date: 2026-12-08
Status: draft, awaiting approval
Doot (दूत, "envoy": the one sent to do a job) is a LogicHuddle project.

## 1. Intent

A reusable base for building AI agents. The runtime is written once; every new
agent is written as *content*: an `AGENT.md`, tools, skills and workflows.
No new runtime code per agent.

The first agent built on it is a **website generator** (requirements in →
finished local preview out). Others follow, e.g. a **sales-pipeline agent**
that finds prospective buyers. Doot is the product; those agents are its
consumers and its proof.

Design principles:
- **Light.** No heavy runtime services, no registration step, no setup
  ceremony before an agent can run.
- **Provider-agnostic.** Any AI provider can be the brain.
- **Safe by construction.** Every action with an outside effect passes through
  tools and gates that a person controls.

## 2. Goals, non-goals, anti-goals

**Goals**
- Create an agent by writing `AGENT.md`, tools, skills and workflows only.
- Built-in capabilities: chat UI, maker/checker loop, gates and sign-off,
  lockdown, rehearsal (dry-run), caps (spend limits), recall (memory), clock
  (scheduler), runs queue with journal (resume after crash), pulse (live
  updates), MCP server endpoint, trials (evaluations).
- Provider-agnostic brains behind one interface.
- Install existing Agent Skills–standard skills (e.g. a taste/design skill)
  without converting them.
- Get to a working website generator fast.

**Non-goals (v1)**
- Serverless deployment (e.g. Azure Functions).
- Gemini and OpenCode brains (interface designed for them; built next).
- Backup-brain failover.
- A container per job.
- Skills calling other skills.

**Anti-goals (failure even if it "works")**
- Any action with an outside effect (booking, paying, emailing, publishing)
  that bypasses tools and gates.
- The agent writing, editing or installing its own tools or workflows.
- Running unreviewed code (e.g. scripts bundled in an installed skill).
- Registration steps, per-role folders, or heavy runtime dependencies.
- A new agent requiring changes to the runtime.

## 3. Constraints

- Node.js ≥ 22, plain ESM JavaScript.
- Production: **one Docker container on a VM**.
- Auth: a Claude subscription token (`CLAUDE_CODE_OAUTH_TOKEN`) is acceptable
  for the owner and their team. Anything sold to customers runs on API keys;
  nothing in the design may assume a subscription.
- The website templates (§10) are third-party prompts from motionsites.ai;
  their terms must be checked before commercial use.

## 4. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| A | Shell out to `claude -p` only | Smallest; Claude only; process/text plumbing |
| B | Claude Agent SDK only | Structured results; still Claude only; the owner chose the `claude -p` CLI for the driver |
| C | Own multi-provider loop on raw APIs | Any provider; must build file/shell tools and context handling; no subscription logins |
| **D** | **Brain drivers behind one interface** | **Chosen.** Each vendor's own harness, subscription or API key, any provider via OpenCode; more drivers to test |

Using OpenCode as *the* runtime was rejected: a heavy dependency we don't
control. It is one driver instead.

## 5. Architecture

### 5.1 Vocabulary

| Term | Meaning |
|---|---|
| **agent** | One deployable assistant: `AGENT.md` + tools + skills + workflows |
| **brain** | The AI-calling layer; drivers are `@logichuddle/doot-brain-*`; call is `brain.ask()` |
| **maker / checker** | The two roles: maker does the work, checker independently approves it |
| **tool** | A person-written action; the only way the agent affects anything |
| **skill** | A playbook: instructions for a kind of job (Agent Skills format) |
| **workflow** | Deterministic code for a job that repeats the same way |
| **bench** | The per-job / per-chat working folder |
| **gates** | The safety layer every tool call passes through |
| **sign-off** | Human approval for irreversible tools |
| **lockdown** | Kill switch: denies every irreversible tool |
| **rehearsal** | Dry-run mode: tools report what they would do |
| **caps** | Limits on cost, tokens, iterations, time |
| **triage** | Matches a request to a skill or workflow |
| **cycle** | The main agent loop; strategies `plan-and-act` and `freeform` |
| **runs** | The job queue |
| **journal** | Recorded progress, used to resume |
| **recall** | Memory |
| **clock** | Scheduler |
| **pulse** | Live updates to the chat UI |
| **trials** | Evaluations |

### 5.2 Package structure

Doot is a **set of npm packages**, not a template to copy. An agent is a
small project that depends on them; upgrading the packages upgrades every
agent.

**This repo — an npm-workspaces monorepo:**

```
doot/   (this repo)
├── package.json                 workspaces: packages/*, examples/*
├── packages/
│   ├── runtime/                 @logichuddle/doot-runtime
│   │   ├── src/
│   │   │   ├── index.mjs        public API (below); nothing else is importable
│   │   │   ├── start.mjs        boot: load agent folder → validate → serve
│   │   │   ├── loader/          AGENT.md, tools/, skills/, workflows/ discovery + §5.11 validation
│   │   │   ├── brains/          interface, registry, price table
│   │   │   ├── core/            triage, cycle + strategies, maker/checker,
│   │   │   │                    gates, caps, runs, journal, recall, clock, prompts
│   │   │   ├── workflow/        runner: tool(), decide(), build(), replay journal
│   │   │   ├── bench/           backend interface + `local` folder backend
│   │   │   ├── http/            HTTP server, API routes
│   │   │   ├── mcp/             MCP server endpoint (exposes skills/workflows)
│   │   │   ├── chat/            chat UI assets + pulse
│   │   │   └── skills-install/  copy skill, list scripts, offer tool scaffolds
│   │   └── package.json
│   ├── brain-claude-code/       @logichuddle/doot-brain-claude-code   (v1)
│   ├── brain-gemini-cli/        @logichuddle/doot-brain-gemini-cli    (later)
│   ├── brain-opencode/          @logichuddle/doot-brain-opencode      (later)
│   ├── cli/                     @logichuddle/doot-cli → `doot` command
│   ├── create-agent/            npm create @logichuddle/doot-agent my-agent
│   └── testing/                 @logichuddle/doot-testing: mock brain, tool/workflow
│                                test helpers, trials runner
├── docker/
│   └── Dockerfile.base          base image: Node + runtime + brain CLIs
│                                (claude; later gemini, opencode) + headless browser
├── examples/
│   └── hello-agent/             minimal agent; used by the runtime's own tests
└── docs/
```

Brains are separate packages so an agent installs only the providers it uses,
and a new provider never touches the runtime.

**Public API of `@logichuddle/doot-runtime`** (the only contract agents rely on):

| Export | Used in |
|---|---|
| `defineTool({...})` | `tools/<name>/tool.mjs` |
| `defineWorkflow({ meta, run })` | `workflows/<name>/workflow.mjs` |
| `defineConfig({...})` | `agent.config.mjs` |
| `z` (re-exported zod) | schemas, so agents share the runtime's zod version |
| `start({ dir })` | programmatic boot (the CLI calls this) |
| JSDoc types for tool and workflow context (`args`, `sh`, `bench`, `tool`, `decide`, `build`, `log`, `signal`) | editor help |

Extension points through config, never by editing the runtime: extra brain
drivers, sign-off handler, recall store, bench backend.

**`doot` CLI:**

| Command | Does |
|---|---|
| `doot dev` | run the agent locally with reload |
| `doot start` | run in production (what the Docker image calls) |
| `doot validate` | run startup validation (§5.11) without starting |
| `doot doctor` | check Node, brain CLIs, logins/keys |
| `doot new tool\|skill\|workflow <name>` | scaffold one item |
| `doot skill install <path\|git-url>` | §5.6 install |
| `doot run <workflow> --input file.json` | run one workflow once |
| `doot trial` | run the agent's trials |

**An agent project (its own repo):**

```
website-generator/
├── package.json        deps: @logichuddle/doot-runtime, @logichuddle/doot-brain-claude-code
│                       scripts: dev / start / validate / test
├── agent.config.mjs    technical settings
├── AGENT.md
├── tools/  skills/  workflows/
├── trials/             optional
├── tests/              optional, using @logichuddle/doot-testing
├── Dockerfile          FROM doot-base:<version>; COPY . ; npm ci; CMD doot start
└── docker-compose.yml  ports, env (tokens/keys), bench volume
```

`npm create @logichuddle/doot-agent my-agent` produces exactly this, with one sample
tool, skill and workflow, and a `.gitignore` covering `bench/`. The
**architect** skill (for Claude Code) interviews the author and fills these in.

**Versioning and compatibility**
- Semver across all `@logichuddle/doot-*` packages, released together (one version).
- The agent-folder format is the compatibility contract: `AGENT.md` carries
  `format: 1`; the runtime refuses formats it doesn't know, naming the fix.
- Breaking changes to the format or public API only in major versions, with
  an upgrade note.
- Safety rules (§5.10) live in the runtime and its tests, documented in
  `SAFETY.md`; agents can't weaken them by editing files they own.

**Distribution:** private registry (GitHub Packages) by default; the builder
may choose another private registry. The base Docker image is published with
the same version tag.

### 5.3 Agent layout (what an agent author writes)

```
my-agent/
├── AGENT.md            identity, house rules, tone, default brains
├── agent.config.mjs    technical settings: port, caps, concurrency, bench path
├── tools/              the ONLY place actions exist; written by people
│   └── <tool-name>/tool.mjs  (+ optional scripts in any language)
├── skills/             playbooks; Agent Skills standard
│   └── <skill-name>/SKILL.md  (+ optional references/, scripts/)
├── workflows/          deterministic code for repeated jobs
│   └── <workflow-name>/workflow.mjs
└── bench/              runtime working folders (git-ignored)
```

### 5.4 `AGENT.md`

Like `CLAUDE.md` for the agent. Always loaded as the base of every brain
call's system prompt.

```markdown
---
format: 1
name: website-generator
brains:
  maker:   claude-code/sonnet
  checker: claude-code/opus
  fast:    claude-code/haiku
---
# Who you are
…
# House rules (apply to every skill and workflow)
…
# Tone
…
```

### 5.5 Tools

- One central set in `tools/`. Skills and workflows **reference** tools by
  name; they own none.
- Written and changed only by people. The agent can never create, edit or
  install a tool.
- One folder per tool, auto-discovered:

```js
export default defineTool({
  name: 'send-email',
  description: '…',
  inputSchema: z.object({ … }),
  reversible: false,          // false → sign-off required
  idempotent: false,
  async run({ args, sh, bench, signal }) { … },
});
```

- `sh` runs a command (e.g. a bundled Python script) with cwd = the job's
  bench folder. Plain `child_process`.
- Every tool call passes through gates (§5.10).

### 5.6 Skills (playbooks)

- Format **is** the Agent Skills standard (agentskills.io; what Claude uses):
  a folder with `SKILL.md` (`name`, `description` frontmatter + instructions),
  optional `references/`, optional `scripts/`.
- Optional frontmatter extensions; a plain skill lacks them and gets the safe
  default:

| Field | Meaning | Default |
|---|---|---|
| `tools: [..]` | tools from `tools/` this skill may use | none (instruction-only) |
| `hands: files` | brain may read/write files inside the bench (§5.9) | off |
| `brains:` | override maker/checker brain | `AGENT.md` defaults |
| `strategy:` | `plan-and-act` or `freeform` | `plan-and-act` |

- Flat: a skill never invokes another skill.
- Selection by progressive disclosure: at startup only names + descriptions
  are loaded; triage matches a request to one skill or workflow; then that
  skill's full body and **only its listed tools** are loaded for the job.
- Reference files: the brain may read files in the active skill's folder
  (read-only), so long references load on demand.
- **Installing** (`doot skill install <path|git-url>`): copy the folder into
  `skills/`. Instruction-only skills work immediately. Bundled `scripts/` are
  **never executed**; the installer lists them and offers to scaffold each as a
  tool in `tools/` for human review. Until converted, the skill runs without
  them.

### 5.7 Workflows

For jobs that repeat the same way. Plain JavaScript, run deterministically.

```js
export default defineWorkflow({
  meta: {
    name: 'book-ticket',
    description: '…',                    // used by triage
    tools: ['search-flights', 'book-flight', 'send-email'],
    skills: ['travel-taste'],            // optional guidance for decide()
    trigger: { onRequest: true, schedule: null },   // cron string to schedule
    inputSchema: z.object({ … }),
  },
  async run({ input, tool, decide, build, bench, log }) {
    const flights = await tool('search-flights', { … });
    const choice = await decide({
      question: 'Pick the best flight for this traveller.',
      context: { flights, budget: input.budget },
      returns: z.object({ flightId: z.string(), reason: z.string() }),
      // check: true (default) · brain: override · skill: 'travel-taste'
    });
    await tool('book-flight', { flightId: choice.flightId }); // sign-off applies
    await tool('send-email', { … });
  },
});
```

- **`tool(name, args)`** — the only way to act; restricted to `meta.tools`;
  passes through gates.
- **`decide({ question, context, returns })`** — a judgement call between
  fixed steps: maker answers in the declared shape → checker checks it against
  the context → rejected: maker retries with the checker's feedback (up to the
  configured limit) → still rejected: the workflow pauses and asks the human.
  Answers that don't match `returns` are retried, then fail. Cannot call tools.
- **`build({ skill, input })`** — runs one skill with `hands: files` in the
  bench to produce files (e.g. HTML). No tools. Returns the paths written.
- **Journal and resume:** every `tool()`/`decide()`/`build()` call is recorded
  in order with its result. On restart, `run()` executes from the top and
  completed calls return their recorded result without re-running, so a
  completed irreversible step never repeats. Workflows must make calls in a
  deterministic order; a replay that diverges from the journal fails loudly.
  A step waiting for sign-off or human input asks again after restart.
- Written by people only.
- Triggers: chat/MCP request (via triage), clock (cron), HTTP API, `doot run`.

### 5.8 Brains

One interface:

```js
brain.ask({
  role: 'maker' | 'checker' | 'fast',
  system,           // AGENT.md + skill body + tool list
  prompt,
  session,          // maker: job session id to resume; checker/fast: null
  cwd,              // bench folder
  hands,            // 'none' (default) | 'files'
  readDirs,         // optional folders the brain may read (active skill folder)
  schema,           // optional structured output (for decide(), triage)
  attachments,      // optional [{ type: 'image', path }], e.g. screenshots
  onEvent,          // optional live stream: thinking text, tool use, usage
  signal, timeoutMs,
}) → { text, data?, session, usage: { inputTokens, outputTokens, costUsd } }
```

**Way 2 is the model:** the brain only produces text; Doot runs the loop and
every tool. Brains never act on their own (except fenced file writing via
`hands: files`).

- **v1 driver: `claude-code`, built on the `claude -p` CLI** (not the Agent
  SDK). One process per call:
  `claude -p <prompt> --output-format stream-json --verbose
  --include-partial-messages --model <m> --system-prompt <system> --tools ""`
  plus `--resume <id>` for the maker. Replacing Claude Code's own system
  prompt and disabling its tools keeps every call small and cache-friendly.
  `hands: files` allows only `Read`, `Write`, `Edit` and installs a
  pre-tool hook (via `--settings`) that blocks paths outside the bench.
  The stream is parsed into `onEvent` callbacks and the final result message
  into `AskResult`. Exact flags are verified against the installed CLI
  version. Auth by subscription token or `ANTHROPIC_API_KEY`.
- **Roles:** `maker` (does the work), `checker` (independent review),
  `fast` (cheap model for triage and summaries; default
  `claude-code/haiku`).
- **Next:** `gemini-cli` (`gemini -p --output-format json`; Google login or API
  key) and `opencode` (`opencode serve` via its SDK; 75+ providers).
- **Thinking only by default:** every driver disables the vendor's built-in
  tools. `hands: 'files'` enables only read/write/edit restricted to `cwd`;
  never shell, network or other built-ins.
- **Tool requests are structured replies:** the maker replies with JSON in a
  fixed shape (plan, step action, tool name + arguments, final answer),
  enforced with `--json-schema` on Claude and a JSON-only instruction on other
  brains; the runtime validates it and runs the tool through gates. Native
  function calling can come later behind the same interface.
- Drivers that don't support `attachments` reject them clearly.
- Cost: drivers that report only tokens convert via a price table, so caps
  work for every brain.
- Brain and model are chosen per role: `AGENT.md` defaults → skill/workflow
  override → per-`decide()` override.

### 5.9 Maker / checker and the cycle

**Roles, not registered entities.** Each is just a `brain.ask()` call.

- Maker keeps the job's session (history).
- Checker runs without a session every time, so its judgement is independent.
- Default: same provider, stronger checker model. Any mix allowed.

**`plan-and-act` strategy** (default for skills):
1. Maker writes a plan.
2. Checker approves or rejects it; maker re-plans on rejection (limit).
3. Steps run one by one through tools.
4. Steps using irreversible tools are checked by the checker, then need
   sign-off.
5. Step failure → maker re-plans from the failure (limit).
6. Maker writes the final answer.

**`freeform` strategy:** maker loops (think → tool → observe) until done,
within caps; checker reviews irreversible steps.

Limits in `agent.config.mjs`: `maxPlanRejects`, `maxStepRejects`,
`maxReplans`, `checkPolicy: 'irreversible' | 'all'`.

**Bench:**
- One folder per job (`bench/jobs/<id>/`) and per chat
  (`bench/chats/<id>/`), inside the single agent container. Created on first
  use, kept while a chat is active, deleted on job end / idle timeout.
- Brains start with `cwd` = that folder; tools' `sh` runs there; with
  `hands: files` the brain may write only there.
- Concurrency: one number (`runs.concurrency`).
- Backend interface (`local` folder now) leaves room for `docker`/`cloud`.

**Chat:** plain question-and-answer with no tools is allowed (identity from
`AGENT.md`, recall works). Any request that needs an action must route to a
skill or workflow; otherwise the agent says it can't.

### 5.10 Safety rules (enforced by the runtime, tested, in `SAFETY.md`)

1. A tool with `reversible: false` needs sign-off; no sign-off handler
   configured means denied, never allowed.
2. Gate order: lockdown (irreversible tools) → per-tool policy override →
   reversibility → default policy. A per-tool `allow` cannot defeat lockdown.
3. Denials are values, not exceptions:
   `{ ok: false, error: 'gate_denied', reason }` with reasons
   `policy_denied`, `signoff_denied`, `lockdown`, `rehearsal`,
   `outside_bench`, `invalid_input`. The maker sees the denial and explains or
   re-plans.
4. The sign-off handler receives the tool and its exact arguments; only the
   exact value `'signed'` permits.
5. Tool inputs are validated against `inputSchema` before running.
6. A skill or workflow sees only the tools it lists.

### 5.12 Live progress (pulse)

Because Doot runs the loop, everything that happens is streamed live to the
chat UI and the `/api/pulse` stream. The event list is open-ended (new kinds
can be added without changing clients, which ignore unknown kinds). v1 emits:

| Event | Shows |
|---|---|
| `thinking` | maker/checker/fast text as it streams, word by word |
| `plan` | the plan as a checklist; updated as steps start, finish, fail |
| `step` | step started / done / failed, with its goal |
| `tool_call` | tool name and exact arguments |
| `tool_result` | result (collapsed in UI), or the gate denial and reason |
| `check` | checker verdict and feedback |
| `signoff` | waiting for sign-off, with tool and arguments, Sign/Deny |
| `decide` | a workflow decision: question, proposal, verdict |
| `build` | files written by `build()` |
| `compact` | a large result was summarised (§5.13) |
| `cost` | running cost/tokens against caps |
| `answer` / `error` | final outcome |

Every event carries `runId`, `seq`, `at`, and `role` where relevant.

### 5.13 Context compaction

Goal: small prompts every turn, so long jobs stay cheap.

a. **Compact turn state, not full history.** Each maker turn receives: the
   task, the plan with ticks, a one-paragraph summary per finished step, and
   only the latest tool result in full. Full history is never re-sent.
b. **Shrink large results.** A tool result over `compact.maxResultChars`
   (default 4000) is summarised by the `fast` role before it enters the
   maker's context; the full result is saved in the bench
   (`bench/.../results/<seq>.json`) and its path is mentioned so a later step
   can ask for it.
c. **Backstop:** the maker's resumed Claude session auto-compacts when long.

The system prompt (AGENT.md + skill + tools) stays identical across turns of a
job so the provider's prompt cache applies.

### 5.11 Startup validation

The agent refuses to start, naming the problem, if: `AGENT.md` is missing or
its `format` is unknown; a skill or workflow lists a tool missing from
`tools/`; two items share a name; a tool lacks `reversible`; a workflow's
`meta` is invalid.

## 6. Failure handling (v1)

| Failure | Behaviour |
|---|---|
| Brain hiccup (rate limit, timeout, 5xx) | Retry with backoff (few attempts) |
| Brain down / auth expired | Stop the job with a clear reason; resumable from the journal |
| Tool error | Returned to the maker as an observation; irreversible tools never auto-retried |
| No skill/workflow matches | Say so; no action |
| `decide()` rejected repeatedly | Pause and ask the human |
| Cap reached | Pause, save to journal, pulse a notice |
| Process restart mid-job | Resume from the journal |

## 7. v1 scope

**Build now:** packages `runtime`, `brain-claude-code`, `cli`,
`create-agent`, `testing`, base Docker image; `AGENT.md`, tools, skills
(incl. install + script listing), workflows with `tool()`/`decide()`/`build()`,
maker/checker with both strategies, gates and safety rules, caps, runs +
journal, recall, clock, pulse, chat UI, MCP endpoint, trials, folder bench,
startup validation, Docker on a VM.

**Later:** `brain-gemini-cli`, `brain-opencode`, backup brains, serverless
deployment, container bench, native function calling.

**Done when** the website generator (§8) runs end to end on it, and a second,
unrelated toy agent runs with zero runtime changes.

## 8. First consumer: website generator (validation example)

Not part of Doot; shown to prove it covers a real job. All of it is in
v1.

**Templates:** `…/WebsiteGenerator/TemplateCollection/motionsites-free-prompts`
— 197 build prompts (6–25 KB each, ~75 categories, `CATALOG.md`), each a
detailed spec for AI coding tools (e.g. single `index.html`, three.js/GSAP,
exact colours and assets). Some are whole pages, some single sections.

```
website-generator/
├── AGENT.md
├── tools/      read-template, search-template-index, serve-preview,
│               screenshot-page (headless browser)
├── skills/     taste (installed as-is), compose-site-spec, build-page (hands: files)
└── workflows/
    ├── index-templates   one-off: reads all prompts → rich index (mood,
    │                     colours, sections, libraries, animation weight)
    └── build-site
        1. read requirements                                   code
        2. decide: which templates/sections fit                maker + checker
        3. decide: write combined spec (new colours, copy)     maker + checker, taste skill
        4. build: index.html from spec                         build-page, hands: files
        5. serve-preview → screenshot-page                     tools
        6. decide: matches spec and looks good?                checker + taste, screenshot attached
           no → back to 4 (max 3 rounds), then deliver best + notes
        7. return preview URL                                  no human checkpoint before this
```

`serve-preview` runs a static file server inside the container on one port
(default 8080, published by Docker Compose), serving `bench/jobs/<id>/` at
`/<id>/`.

## 9. Left to the builder

- Retry counts and backoff; idle timeout for chat folders.
- Exact `doot` CLI flags.
- How triage scores matches.
- Storage engine for runs/journal/recall (SQLite suggested).
