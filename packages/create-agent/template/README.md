# {{name}}

A Pipeotter agent. The runtime loads this folder. The maker brain plans the work. The checker brain reviews irreversible steps.

## Folders

- `tools/` — one folder per tool. Each `tool.mjs` is something the runtime can run. Set `reversible: false` when the action is not safe to undo.
- `skills/` — instructions for the maker. A skill lists the tools it may use.
- `workflows/` — a fixed sequence of steps, started by a request or a schedule.
- `trials/` — checks that the agent still does the job you expect.

The bench is the working folder for a job or a chat (`bench/`). It is listed in `.gitignore`.

## Safety rules

Gates check every tool call before it runs.

- A tool with `reversible: false` needs sign-off. If nobody is set up to sign off, the call is denied.
- Lockdown denies every irreversible tool. Allowing one tool does not override lockdown.
- A denial comes back as a value (`gate_denied` and a reason). The maker can explain it or try another plan. It is not an exception.
- Sign-off allows the call only when the answer is exactly `signed`.
- Inputs are checked against the tool schema before the tool runs.
- A skill or workflow can use only the tools it lists.
- Paths outside the bench are denied.
- Rehearsal checks the call and never runs the tool.

## Next

```
npm install
npx pipeotter doctor
npx pipeotter dev
```

`npm start` runs the agent. `npm run validate` checks the folder. `npm run trial` runs the trials.
