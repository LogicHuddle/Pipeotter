# Doot

Doot (दूत, "envoy") — a LogicHuddle framework for building AI agents from an AGENT.md, tools, skills and workflows.

## Create your first agent

Prerequisites: Node 22 or newer, and the `claude` CLI installed. The agent's brain always runs the `claude` binary, so it must be on your PATH and either logged in or given `CLAUDE_CODE_OAUTH_TOKEN`.

```sh
npm create @logichuddle/doot-agent my-agent
cd my-agent
npm install
npx doot doctor
npx doot dev
```

`doctor` checks your setup; `dev` starts the agent for local chat.

A new agent has an `AGENT.md` and four folders:

- `tools/` — code the agent can call
- `skills/` — reusable instructions
- `workflows/` — multi-step procedures
- `trials/` — tests that check the agent behaves

## Use Doot from a local clone (no npm publish)

To build agents against your local copy of Doot before (or without) publishing, run these from the Doot repo:

```sh
npm install
npm run local:create -- my-agent --dir ~/agents   # creates ~/agents/my-agent
cd ~/agents/my-agent
npx doot doctor
npx doot dev
```

`local:create` packs every Doot package into `.local-packs/` (exactly what npm would ship), scaffolds the agent, points its Doot dependencies at those files, installs and validates it. After you change Doot, refresh an agent with `npm run local:update -- --dir ~/agents/my-agent`.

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
