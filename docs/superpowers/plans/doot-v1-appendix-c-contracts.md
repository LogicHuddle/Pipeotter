# Appendix C — Data, API and file contracts

## C.1 SQLite schema (`packages/runtime/src/store/db.mjs`)

`openStore(path)` uses `new DatabaseSync(path)` from `node:sqlite`, creates
the parent folder, runs `PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;`,
then migrations tracked in `PRAGMA user_version`.

Migration 1:

```sql
CREATE TABLE runs (
  id          TEXT PRIMARY KEY,            -- crypto.randomUUID()
  seq         INTEGER NOT NULL,            -- monotonic submit order
  kind        TEXT NOT NULL,               -- auto | skill | workflow | chat
  name        TEXT,
  input       TEXT NOT NULL,               -- JSON
  chat_id     TEXT,
  status      TEXT NOT NULL,               -- queued | running | waiting | done | failed | paused
  waiting     TEXT,                        -- JSON { question, kind, payload } or NULL
  output      TEXT,                        -- JSON or NULL
  error       TEXT,                        -- JSON { code, message } or NULL
  caps        TEXT,                        -- JSON caps snapshot or NULL
  session     TEXT,                        -- maker session id or NULL
  created_at  TEXT NOT NULL,               -- ISO 8601
  updated_at  TEXT NOT NULL
);
CREATE INDEX runs_status ON runs(status, seq);

CREATE TABLE journal (
  run_id   TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  seq      INTEGER NOT NULL,               -- 0-based order within the run
  kind     TEXT NOT NULL,                  -- ask | tool | decide | build | wait
  key      TEXT NOT NULL,
  value    TEXT NOT NULL,                  -- JSON
  at       TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);

CREATE TABLE events (
  run_id TEXT NOT NULL, seq INTEGER NOT NULL, body TEXT NOT NULL,
  PRIMARY KEY (run_id, seq)
);                                         -- last 500 pulse events per run, for replay on reconnect

CREATE VIRTUAL TABLE recall USING fts5(scope, text, created_at UNINDEXED);

CREATE TABLE chat_turns (
  chat_id TEXT NOT NULL, seq INTEGER NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, at TEXT NOT NULL,
  PRIMARY KEY (chat_id, seq)
);
```

Node may print an experimental warning for `node:sqlite` on some 22.x versions.
Do not remove warning listeners in code. The CLI silences it with its shebang:
`#!/usr/bin/env -S node --disable-warning=ExperimentalWarning`.

## C.2 HTTP API (`packages/runtime/src/http/server.mjs`)

JSON in/out, `express.json({ limit: '1mb' })`. Errors are
`{ "error": "<code>", "message": "<human text>" }`.

| Method & path | Body | Success | Errors |
|---|---|---|---|
| `GET /api/agent` | — | `200 { name, skills: [{ name, description }], workflows: [{ name, description, onRequest, schedule }] }` | |
| `POST /api/requests` | `{ text: string, chatId?: string }` | `202 { runId, chatId }` (new `chatId` = randomUUID when absent) | `400 invalid_body`, `429 queue_full` |
| `POST /api/workflows/:name` | `{ input: object }` | `202 { runId }` | `404 unknown_workflow`, `400 invalid_input` (zod message), `429 queue_full` |
| `GET /api/runs/:id` | — | `200 Run` (C.3) | `404 unknown_run` |
| `GET /api/runs?limit=50` | — | `200 Run[]` newest first | |
| `POST /api/runs/:id/answer` | `{ value: any }` | `200 { ok: true }` | `404`, `409 not_waiting` |
| `POST /api/runs/:id/signoff` | `{ decision: "signed" \| "denied" }` | `200 { ok: true }` | `404`, `409 not_waiting`, `400 invalid_body` |
| `GET /api/pulse?runId=&chatId=` | — | SSE stream (C.4) | |
| `GET /api/chats/:chatId` | — | `200 { turns: [{ role, text, at }] }` | |
| `GET /`, `GET /chat` | — | chat UI HTML | |
| `ALL /mcp` | — | MCP Streamable HTTP | |

Bind address: `config.host` (default `127.0.0.1`), port `config.port`
(default 3000).

## C.3 Run object (API shape)

```json
{ "id": "…", "kind": "auto", "name": "greeter", "input": { "text": "hi" },
  "chatId": "…", "status": "waiting",
  "waiting": { "kind": "signoff", "question": "Run write-note?",
               "payload": { "tool": "write-note", "args": { "text": "…" } } },
  "output": null, "error": null,
  "createdAt": "2026-12-08T10:00:00.000Z", "updatedAt": "…" }
```

`output` for skills and chat: `{ "answer": "…" }`; for workflows: whatever
`run()` returned. `error`: `{ "code": "brain_auth" | "brain_unavailable" |
"journal_divergence" | "plan_rejected" | "step_rejected" | "max_replans" |
"gave_up" | "protocol" | "tool_failed" | "internal", "message": "…" }`.
Paused runs: `status: "paused"`, `error.code` = `"caps:iterations"` etc.

## C.4 Pulse events (SSE)

Each SSE message: `event: pulse\ndata: <json>\n\n`. Heartbeat comment
`: ping\n\n` every 15 s. On connect with `runId`, replay that run's stored
events first (table `events`), then live ones.

Common fields on every event: `{ type, runId, seq, at }` (`seq` increments per
run). Kinds (open-ended; clients must ignore unknown `type`s gracefully):

| `type` | Extra fields |
|---|---|
| `run` | `status`, `waiting?`, `error?` (mirrors the Run on every change) |
| `thinking` | `role` (`maker`/`checker`/`fast`), `text` (a delta; concatenate per `role`+`callId`), `callId` |
| `plan` | `steps: [{ id, goal, state: 'pending'\|'current'\|'done'\|'failed' }]` |
| `step` | `stepId`, `state: 'started'\|'done'\|'failed'`, `summary?` |
| `tool_call` | `tool`, `args`, `reversible` |
| `tool_result` | `tool`, `ok`, `preview` (first 500 chars), `denied?: { reason }`, `savedTo?` |
| `check` | `target: 'plan'\|'step'\|'decision'\|'build'`, `approved`, `feedback` |
| `signoff` | `tool`, `args` (also reflected in `run.waiting`) |
| `decide` | `question`, `proposal`, `final: boolean` |
| `build` | `files: string[]` |
| `compact` | `from`, `to` (character counts), `savedTo` |
| `cost` | `costUsd`, `tokens`, `iterations`, `caps: { maxCostUsd, maxTokens, maxIterations }` |
| `answer` | `text` |
| `error` | `code`, `message` |

## C.5 Mock brain script format (`@logichuddle/doot-testing`)

```js
mockBrain({
  maker:   [reply, reply, …],     // consumed in order
  checker: [reply, …],
  fast:    [reply, …],
})
```

A `reply` is one of:
- an object ⇒ returned as `data` (and `text = JSON.stringify(obj)`),
- a string ⇒ returned as `text` (no `data`),
- `{ throw: { retryable?: boolean, code?: string, message } }` ⇒ the call rejects,
- a function `(req) => reply`.

Each call also emits `onEvent({ kind: 'thinking', text })` once with the text,
and returns `usage: { inputTokens: 100, outputTokens: 10, costUsd: 0.001 }`,
`session: role === 'maker' ? 'mock-session' : null`. Running out of replies
throws `Error('mockBrain: no more <role> replies')`. `brain.calls` records
`{ role, model, system, prompt, session, hands, schemaName }`.

The CLI/e2e hook: when env `DOOT_MOCK_BRAIN` names a JSON file with the same
`{ maker, checker, fast }` arrays (objects/strings only), `start()` registers
`mockBrain(script)` as driver `claude-code` instead of the real one.
Documented as test-only.

## C.6 `examples/hello-agent` (exact files)

`AGENT.md`:
```markdown
---
format: 1
name: hello-agent
brains:
  maker: claude-code/sonnet
  checker: claude-code/opus
  fast: claude-code/haiku
---
# Who you are
You are Hello, a small demo assistant for testing Doot.

# House rules
- Be brief.
- Never write a note without the user's sign-off.
```

`agent.config.mjs`:
```js
import { defineConfig } from '@logichuddle/doot-runtime';
export default defineConfig({ port: 3000 });
```

`tools/echo/tool.mjs`:
```js
import { defineTool, z } from '@logichuddle/doot-runtime';
export default defineTool({
  name: 'echo',
  description: 'Returns the text it is given. Read-only.',
  inputSchema: z.object({ text: z.string() }),
  reversible: true, idempotent: true,
  async run({ args }) { return { text: args.text }; },
});
```

`tools/write-note/tool.mjs`:
```js
import fs from 'node:fs/promises';
import path from 'node:path';
import { defineTool, z } from '@logichuddle/doot-runtime';
export default defineTool({
  name: 'write-note',
  description: 'Writes a note file into the job folder. Irreversible.',
  inputSchema: z.object({ text: z.string().max(2000) }),
  reversible: false, idempotent: false,
  async run({ args, bench }) {
    const file = path.join(bench, 'note.txt');
    await fs.writeFile(file, args.text);
    return { file: 'note.txt' };
  },
});
```

`skills/greeter/SKILL.md`:
```markdown
---
name: greeter
description: Greets the user by name and echoes a short message back.
tools: [echo]
---
When asked to greet someone, plan one step: echo a friendly greeting with
their name, then give it as the answer.
```

`workflows/note-day/workflow.mjs`:
```js
import { defineWorkflow, z } from '@logichuddle/doot-runtime';
export default defineWorkflow({
  meta: {
    name: 'note-day',
    description: 'Writes a short note about the given topic after choosing a title.',
    tools: ['echo', 'write-note'],
    trigger: { onRequest: true, schedule: null },
    inputSchema: z.object({ topic: z.string() }),
  },
  async run({ input, tool, decide }) {
    const echoed = await tool('echo', { text: input.topic });
    const pick = await decide({
      question: 'Choose a short title for a note about this topic.',
      context: { topic: echoed.text },
      returns: z.object({ title: z.string().max(60) }),
    });
    await tool('write-note', { text: `${pick.title}\n\n${input.topic}` });
    return { title: pick.title };
  },
});
```

`trials/greet.trial.mjs`:
```js
import { defineTrial } from '@logichuddle/doot-testing';
export default defineTrial({
  name: 'greets by name',
  request: 'Please greet Asha',
  expect: (output) => /asha/i.test(output.answer) || 'answer does not mention Asha',
});
```

`test/mock-script.json` (for e2e and CLI tests) — maker/checker/fast replies
that drive: triage → greeter skill (plan 1 step, step tool_call echo,
step_done, final answer "Hello Asha!"); and triage → note-day workflow
(decide `{ "title": "Tea" }`, checker approves).

## C.7 Chat UI (`packages/runtime/src/chat/index.html`)

Single self-contained file (inline CSS and JS, no build, no external CDN).
Layout:

```
┌───────────────────────────────────────────────┬───────────────────────┐
│ {agent name}                     cost $0.04 ▓░│ Live                  │
├───────────────────────────────────────────────┤ ┌───────────────────┐ │
│ You: book a hotel in Pune                     │ │ Plan              │ │
│ Agent: …streaming text…                       │ │ [x] 1 confirm     │ │
│                                               │ │ [>] 2 search      │ │
│ ✋ Sign-off needed: book-hotel {…}             │ │ [ ] 3 book        │ │
│    [Sign]  [Deny]                             │ └───────────────────┘ │
│                                               │ 🧠 maker: …           │
├───────────────────────────────────────────────┤ 🔧 search-hotels {…}  │
│ [ message …                        ] [Send]   │ 📦 12 hotels ▸        │
└───────────────────────────────────────────────┴───────────────────────┘
```

Behaviour: `POST /api/requests` on send (keeps `chatId` in `localStorage`);
subscribe `GET /api/pulse?chatId=`; render each C.4 type in the Live panel
with the icons 🧠 thinking, 📋 plan, 🔧 tool_call, 📦 tool_result (click to
expand `preview`), 🔍 check, ✋ signoff, 🗜 compact, 💰 cost, ✅ answer,
⚠️ error; unknown types as `• {type}` with JSON on click. Sign/Deny call
`POST /api/runs/:id/signoff`. A `waiting` run of kind `input` shows the
question with a text box posting to `/answer`. Light/dark via
`prefers-color-scheme`. All text inserted with `textContent` (never
`innerHTML`) to avoid XSS.

## C.8 Naming guard (`test/names.test.mjs`)

The forbidden patterns are stored **base64-encoded** in the test so the words
never appear in the repo:

```js
const FORBIDDEN = JSON.parse(Buffer.from(process.env.DOOT_FORBIDDEN_B64 ?? DEFAULT_B64, 'base64').toString());
```

`DEFAULT_B64 = "WyJhcHJhIiwiZmxlZXQiLCJmbGVldEFwaSIsImV4ZWN1dGVQcm9tcHQiLCJleGVjdXRlQ29tbWFuZCIsIm1lbWJlcl9uYW1lIiwiXFxiZG9lclxcYiIsIlxcYnJldmlld2VyXFxiIiwiZ3VhcmRyYWlscyIsImFnZW50LWtpdCJd"` (a JSON array of regex sources; compile each with flag `i`). Do not decode it into any file. The test walks `git ls-files`, skips binary files and `docs/superpowers/`,
and fails listing `file:line` for every case-insensitive match.

## C.9 Docker

`docker/Dockerfile.base`:
```dockerfile
FROM node:22-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN npm install -g @anthropic-ai/claude-code@2.1.339
RUN npx -y playwright@1 install --with-deps chromium
WORKDIR /opt/doot
COPY package.json package-lock.json ./
COPY packages ./packages
RUN npm ci --omit=dev && npm link --workspace @logichuddle/doot-cli
WORKDIR /agent
ENV NODE_ENV=production
EXPOSE 3000 8080
CMD ["doot", "start"]
```

Agent `Dockerfile` (template):
```dockerfile
FROM ghcr.io/logichuddle/doot-base:0.1.0
COPY . /agent
RUN npm ci --omit=dev
CMD ["doot", "start"]
```

`docker-compose.yml` (template):
```yaml
services:
  agent:
    build: .
    ports: ["3000:3000", "8080:8080"]
    environment:
      - CLAUDE_CODE_OAUTH_TOKEN
      - ANTHROPIC_API_KEY
      - DOOT_HOST=0.0.0.0
    volumes: ["./bench:/agent/bench"]
    restart: unless-stopped
```

`config.host` reads `process.env.DOOT_HOST` when set.
