# Chat UI redesign — plan

**Goal:** Rebuild `packages/runtime/src/chat/index.html` to match the "Pipeotter chat" design
(reference: `/tmp/design/design.html`, decoded from Sid's export), keeping it a single
self-contained file served by `GET /` and `GET /chat`, with no backend changes.

**Branch:** `feat/chat-ui-redesign` (from `main` @ fd8a49a)

## Design summary (what "done" looks like)

- Dark, warm palette: bg `#0b0b0a`, sidebar `#121211`, lines `#23231f`/`#2c2b27`, ink `#f2efe8`,
  muted `#8a867d`, accent `#C9B79F` (CSS var `--accent`), brand orange `#F7931E` in the logo only.
- Fonts: Inter (body), Space Grotesk (brand/headings), JetBrains Mono (costs, tool names, args).
  Load from Google Fonts with system fallbacks so the page still works offline.
- **Sidebar** (260px, collapses above content on narrow screens): pipeotter logo + wordmark, "New chat",
  "Search chats" (filters recents client-side), "Recents" list, footer showing the agent name.
- **Header**: active chat title, "Agent · online" pill (accent dot), "This chat $X.XXXX · N runs"
  cost box, a Share button (copies a `#chat=<id>` link for this chat).
- **Conversation** (max-width 760px, centered): empty state ("What should Pipeotter do?"); user turns
  as right-aligned bubbles (radius 18 18 4 18); Pipeotter turns with the small Pipeotter avatar, reply text, then:
  - inline **sign-off card** when the run waits for sign-off ("Pipeotter wants to run `tool`", args in a
    code block, Approve/Deny → `POST /api/runs/:id/signoff` with `signed`/`denied`);
  - inline **input card** when the run waits for input (question + field → `POST /api/runs/:id/answer`);
  - collapsible **"What Pipeotter did"** activity card per run: chevron, step count, status pill
    (Running / Needs sign-off / Needs input / Done / Stopped / Failed), run cost; rows with a kind
    chip (PLAN, STEP, DECIDE, TOOL, RESULT, CHECK, SIGN-OFF, COMPACT, BUILD, ERROR, DONE), a label, optional
    mono args; footer: Cost, Tokens, Time, Tool calls.
- **Composer**: rounded panel, auto-growing textarea, Enter sends and Shift+Enter adds a newline,
  a "Tools" button that opens a small popover listing skills/workflows from `GET /api/agent`,
  a round send button (accent when there is text, `#3a3933` when empty), and the footer line
  "Pipeotter can make mistakes. Check important work. · Built by LogicHuddle".
- No attach button and no "…" menu: there is no backend for them (dead controls are worse than none).

## Data mapping (existing API only)

| UI | Source |
|---|---|
| Agent name | `GET /api/agent` → `name` |
| Tools popover | `GET /api/agent` → `skills`, `workflows` |
| Send | `POST /api/requests {text, chatId?}` → `{runId, chatId}` |
| Live events | `EventSource /api/pulse?chatId=` — every event carries `runId` → group into that run's activity card |
| Run cost/tokens | `cost` events (`costUsd`, `tokens` — cumulative per run; take the latest) |
| Time | first event → `answer`/terminal `run` event timestamps (client clock is fine) |
| Status / waiting | `run` events (`status`, `waiting.kind`, `waiting.payload`, `waiting.question`) |
| History on reload | `GET /api/chats/:id` turns; plus `GET /api/runs?limit=100` filtered by `chatId`, each run's events replayed via `EventSource /api/pulse?runId=` (close once terminal) to rebuild activity cards. Turns and runs pair up in order; if pairing is unsure, show turns without cards. |
| Recents | localStorage index `pipeotter.chats` = `[{id, title, at}]` (title = first user message, trimmed to 60 chars); backfilled from `GET /api/runs` (runs with a `chatId`, title from `input.text`) |
| Active chat | `#chat=<id>` in the URL hash, falling back to the `pipeotter.chatId` localStorage key |

## Hard rules

- Never use `innerHTML`/`outerHTML`/`insertAdjacentHTML` (a test enforces this). Build DOM with
  `createElement` + `textContent`. SVG via `createElementNS`.
- Single file, no build step, no external JS. Vanilla JS in an IIFE, like today.
- Wrap all localStorage access in try/catch.
- Accessible: real buttons, `aria-expanded` on the activity toggle, labelled inputs, visible focus ring
  (accent outline), 40px+ hit targets, `prefers-reduced-motion` respected.
- Responsive: under 800px, the sidebar becomes a top bar with a toggle to show recents.

## Tasks (sequential — one file, so no parallel edits)

1. **Shell & chrome** — CSS tokens, layout grid, sidebar (logo, New chat, search, recents, footer),
   header (title, online pill, cost box, Share), composer (textarea, Tools popover, send button, footer).
   Wire send, new chat, recents index, hash routing, agent load. Drop the old Live aside.
2. **Conversation & run cards** — message rendering, streaming of `thinking` (maker) into the reply,
   `answer` replaces it, per-run activity card fed by all event types, status pill, cost footer,
   inline sign-off and input cards, empty state, auto-scroll only when already near the bottom.
3. **History & tests** — rebuild on reload (turns + replayed run events), update
   `packages/runtime/test/http.test.mjs` chat assertions to the new UI (keep the API/endpoint,
   textContent and no-innerHTML checks; replace emoji/"Live"/">Send<" checks with checks for
   "What Pipeotter did", "/signoff", "/answer", "/api/pulse?runId=", `aria-expanded`), run `npm test`.
4. **Visual verification** — run an agent with a mock brain, screenshot with Playwright at 1440 and
   390px wide, compare with the design, fix deltas.

Each task: implementer subagent → spec-and-quality reviewer subagent → fixes → commit.
