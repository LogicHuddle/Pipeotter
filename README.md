# Doot

Doot (दूत, "envoy") — a LogicHuddle framework for building AI agents from an AGENT.md, tools, skills and workflows.

## Create your first agent

Prerequisites: Node 22 or newer, and a Claude login (the `claude` CLI logged in, or `CLAUDE_CODE_OAUTH_TOKEN` set).

```sh
npm create @logichuddle/doot-agent my-agent
cd my-agent
npx doot doctor
npx doot dev
```

`doctor` checks your setup; `dev` starts the agent for local chat.

A new agent has an `AGENT.md` and four folders:

- `tools/` — code the agent can call
- `skills/` — reusable instructions
- `workflows/` — multi-step procedures
- `trials/` — tests that check the agent behaves

Read [SAFETY.md](SAFETY.md) before giving an agent real access.
