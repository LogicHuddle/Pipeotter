# Appendix A — `claude -p` facts (verified)

Verified on 2026-12-08 against Claude Code **2.1.339** on macOS. Re-verify with
`claude --help` if the installed version differs; record differences at the
top of `packages/brain-claude-code/src/index.mjs`.

## A.1 Command line used by the driver

```
claude -p
  --output-format stream-json
  --verbose                              # required with stream-json
  --include-partial-messages             # live text deltas
  --model <model>                        # alias: haiku | sonnet | opus, or full id
  --system-prompt <text>                 # REPLACES Claude Code's default prompt
  --tools ""                             # no built-in tools (brain only)
  --setting-sources ""                   # ignore user/project/local settings
  --strict-mcp-config                    # ignore the user's MCP servers
  --disable-slash-commands               # no skills/commands from the machine
  [--no-session-persistence]             # checker and fast roles only
  [--resume <session-id>]                # maker continuing its session
  [--json-schema <json-schema-string>]   # structured output (decide, triage, verdicts)
  [--input-format stream-json]           # only when sending image attachments
```

The prompt is written to the child's **stdin** (then stdin is closed), never
passed as an argument (avoids argv length limits and shell escaping).

With those flags a trivial Haiku call measured **~600 input tokens**, all of it
cacheable (`cache_creation_input_tokens: 597`). Keep the system prompt
byte-identical across turns of a run so later turns hit the cache.

### File hands (`hands: 'files'`)

Replace `--tools ""` with:

```
--tools Read,Write,Edit,Glob
--permission-mode acceptEdits
--settings '<json>'      # registers the bench-guard PreToolUse hook (A.4)
```

and set env `PIPEOTTER_BENCH=<absolute bench path>` for the child.
`--setting-sources ""` stays: `--settings` still applies.

### Read-only skill folder (`readDirs`)

```
--tools Read,Glob
--add-dir <dir> [<dir> …]
--settings '<json>'      # same hook, with env PIPEOTTER_READ_DIRS=<dirs joined by path.delimiter>
```

The hook allows Read/Glob inside the bench or any `PIPEOTTER_READ_DIRS` entry and
denies Write/Edit entirely in this mode.

## A.2 Stream format (`--output-format stream-json --verbose --include-partial-messages`)

One JSON object per line. Kinds seen, in order, for a plain text reply:

| `type` | `subtype` / `event.type` | Use |
|---|---|---|
| `system` | `init` | contains `session_id`, `model`, `tools` (must be `[]` for brain-only; `["StructuredOutput"]` when `--json-schema` is given) |
| `system` | `status` | ignore |
| `stream_event` | `message_start` | ignore |
| `stream_event` | `content_block_start` | ignore |
| `stream_event` | `content_block_delta` with `event.delta.type === 'text_delta'` | **live text**: `event.delta.text` → `onEvent({ kind: 'thinking', text })` |
| `assistant` | — | full assistant message; `message.content[]` may hold `text` and `tool_use` blocks (only with hands) |
| `user` | — | only with hands: `message.content[]` holds `tool_result` blocks |
| `stream_event` | `content_block_stop`, `message_delta`, `message_stop` | ignore |
| `rate_limit_event` | — | ignore (log at debug) |
| `result` | `success` | **final**; see A.3 |

Unknown line types must be ignored, never fatal. Non-JSON lines are logged and
ignored.

## A.3 The `result` line

Fields the driver reads:

```json
{
  "type": "result",
  "subtype": "success",
  "is_error": false,
  "api_error_status": null,
  "result": "ok",
  "structured_output": { "choice": "B", "reason": "…" },
  "session_id": "107137b7-291a-489e-b5ff-85d392a0820f",
  "total_cost_usd": 0.0001216,
  "usage": {
    "input_tokens": 2,
    "cache_creation_input_tokens": 597,
    "cache_read_input_tokens": 0,
    "output_tokens": 4
  },
  "permission_denials": [],
  "num_turns": 1
}
```

Mapping to `AskResult`:
- `text` ← `result`
- `data` ← `structured_output` (only when `--json-schema` was passed), then
  validated again with the caller's zod schema
- `session` ← `session_id` (return `null` for checker/fast)
- `usage.inputTokens` ← `input_tokens + cache_creation_input_tokens + cache_read_input_tokens`
- `usage.outputTokens` ← `output_tokens`
- `usage.costUsd` ← `total_cost_usd`

### Errors

A failed call still ends with a `result` line, plus **exit code 1**:

```json
{ "type": "result", "subtype": "success", "is_error": true,
  "api_error_status": 404, "api_error_type": "not_found_error",
  "result": "There's an issue with the selected model (no-such-model). …" }
```

`classifyError({ exitCode, isError, apiErrorStatus, text, stderr })`:
- `apiErrorStatus` 429, 500–599, 529, or text/stderr matching
  `/overloaded|rate.?limit|timed? ?out|ECONNRESET|ETIMEDOUT/i` ⇒ `{ retryable: true, code: 'brain_unavailable' }`
- `apiErrorStatus` 401/403, or `/login|invalid api key|authentication|unauthori[sz]ed|oauth/i` ⇒ `{ retryable: false, code: 'brain_auth' }`
- anything else (e.g. 404 model) ⇒ `{ retryable: false, code: 'brain_unavailable' }`
- process exits non-zero with **no** result line ⇒ `{ retryable: true, code: 'brain_unavailable' }`

## A.4 Bench-guard hook (verified working)

`packages/brain-claude-code/hooks/bench-guard.mjs`. Claude Code runs it before
each Read/Write/Edit/Glob, passing JSON on stdin:

```json
{ "session_id": "…", "cwd": "/abs/bench", "hook_event_name": "PreToolUse",
  "tool_name": "Write",
  "tool_input": { "file_path": "/abs/path/a.txt", "content": "hi" },
  "tool_use_id": "toolu_…" }
```

To **deny**, print to stdout and exit 0:

```json
{ "hookSpecificOutput": { "hookEventName": "PreToolUse",
  "permissionDecision": "deny", "permissionDecisionReason": "outside_bench" } }
```

To allow, print nothing and exit 0. The model then sees
`"PreToolUse:Write hook error: outside_bench"` as an error tool result, and
the `result` line lists the call under `permission_denials`.

Rules:
- Path = `tool_input.file_path ?? tool_input.path ?? tool_input.pattern-base`
  (for Glob use `tool_input.path`, defaulting to `cwd`).
- Resolve relative to `cwd`; walk up to the nearest existing ancestor,
  `realpath` it, re-append the remainder; allowed iff the result is inside
  `realpath(PIPEOTTER_BENCH)` (or a `PIPEOTTER_READ_DIRS` entry for Read/Glob).
- `Write`/`Edit` outside the bench ⇒ deny. In read-only mode (`PIPEOTTER_HANDS=read`)
  `Write`/`Edit` ⇒ deny always.
- Any internal error ⇒ deny (fail closed).

Settings JSON passed with `--settings`:

```json
{ "hooks": { "PreToolUse": [ { "matcher": "Read|Write|Edit|Glob",
  "hooks": [ { "type": "command", "command": "node \"<abs path to bench-guard.mjs>\"" } ] } ] } }
```

## A.5 Test fixtures to create

Create these files in `packages/brain-claude-code/test/fixtures/` (hand-written,
shapes from A.2–A.3; no real ids or paths needed):

- `text-ok.jsonl` — init (tools `[]`), two `text_delta` events (`"o"`, `"k"`),
  assistant, result success `result: "ok"`, `session_id: "s-1"`,
  `total_cost_usd: 0.0001`, usage `{2, 597, 0, 4}`.
- `structured.jsonl` — init (tools `["StructuredOutput"]`), result with
  `structured_output: {"choice":"B","reason":"cheaper"}`.
- `model-404.jsonl` — result `is_error: true`, `api_error_status: 404`; the
  fake process exits 1.
- `rate-limit.jsonl` — result `is_error: true`, `api_error_status: 429`; exit 1.
- `auth.jsonl` — result `is_error: true`, `api_error_status: 401`,
  `result: "Invalid API key · Please run /login"`; exit 1.
- `hands-denied.jsonl` — assistant with `tool_use` Write outside, user with
  `tool_result` `is_error: true` content `"PreToolUse:Write hook error: outside_bench"`,
  result with one `permission_denials` entry.
