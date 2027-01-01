# Pipeotter

Pipeotter is a LogicHuddle framework for building AI agents from an AGENT.md, tools, skills and workflows. *Pipe* is the pipeline; the *otter* is the one who connects it together.

## Create your first agent

Prerequisites: Node 22 or newer, and the `claude` CLI installed. The agent's brain always runs the `claude` binary, so it must be on your PATH and either logged in or given `CLAUDE_CODE_OAUTH_TOKEN`.

```sh
npm create pipeotter my-agent
cd my-agent
npm install
npx pipeotter doctor
npx pipeotter dev
```

`doctor` checks your setup; `dev` starts the agent for local chat.

A new agent has an `AGENT.md` and four folders:

- `tools/` — code the agent can call
- `skills/` — reusable instructions
- `workflows/` — multi-step procedures
- `trials/` — tests that check the agent behaves

## Use Pipeotter from a local clone (no npm publish)

To build agents against your local copy of Pipeotter before (or without) publishing, run these from the Pipeotter repo:

```sh
npm install
npm run local:create -- my-agent --dir ~/agents   # creates ~/agents/my-agent
cd ~/agents/my-agent
npx pipeotter doctor
npx pipeotter dev
```

`local:create` packs every Pipeotter package into `.local-packs/` (exactly what npm would ship), scaffolds the agent, points its Pipeotter dependencies at those files, installs and validates it. After you change Pipeotter, refresh an agent with `npm run local:update -- --dir ~/agents/my-agent`.

## Bench cleanup and scheduled runs

`bench.keepDays` and `schedules` live in `agent.config.mjs`:

```js
export default {
  // Delete chat and job folders under the bench not touched for this many days (a positive number; default 30).
  bench: { keepDays: 14 },
  schedules: [
    // `preapprove` lists tools that may run without sign-off in this scheduled run, or 'all'.
    { name: 'daily-note', workflow: 'note-day', cron: '0 9 * * *', preapprove: ['write-note'] },
  ],
};
```

Without `preapprove`, a scheduled run waits for sign-off at any irreversible step. Pre-approval skips that check, so read [SAFETY.md](SAFETY.md) first.

Read [SAFETY.md](SAFETY.md) before giving an agent real access.
