# Pipeotter: rename and linked-agent pipelines — design

**Status:** Part 1 (rename) is done. Part 2 (pipelines) is a draft, waiting for the owner's approval.

## Intent

Doot becomes **Pipeotter**: *pipe* is the pipeline, and the *otter* is the one who connects it
together. Today it runs one agent at a time. The owner wants a light tool where input goes in,
flows through several linked agents, and comes out as a finished result, with every step
visible on a screen. Dify does this but is too heavy; Pipeotter starts small and grows as
needed.

First real use: a topic goes in, and a reel script (later an MP4) comes out.

## Roadmap

- **A (this design):** agents and pipelines are files; a screen runs and watches them.
- **B (later):** add and reorder steps on the screen.
- **C (long term):** a drag-and-connect canvas.

B and C will edit the same pipeline files as A, so pipelines are data (YAML), not code.

## Goals

1. Rename everything from Doot to Pipeotter before the first npm release.
2. Keep several agents in one project and link them in a pipeline file.
3. Run a pipeline from the screen or the terminal.
4. See each step's input, output, status, cost and files, live.
5. Retry from a failed step without paying again for the steps before it.

## Non-goals for A

Editing pipelines on screen, branches, parallel steps, loops, conditions, pipelines inside
pipelines, scheduled pipelines, logins, a plugin store, and the public website.

## Anti-goals

- It needs Docker, an outside database or several services to start.
- A pipeline weakens an agent's existing safety gates or sign-offs.
- A single-agent folder that works today stops working, other than for the rename.

## Part 1: rename

| Today | New |
|---|---|
| GitHub `LogicHuddle/doot` | `LogicHuddle/Pipeotter` (done 2027-01-01) |
| `@logichuddle/doot-cli`, command `doot` | `pipeotter`, command `pipeotter` |
| `create-doot-agent` package | `create-pipeotter` |
| `@logichuddle/doot-runtime` | `@pipeotter/runtime` |
| `@logichuddle/doot-testing` | `@pipeotter/testing` |
| `@logichuddle/doot-brain-claude-code` | `@pipeotter/brain-claude-code` |
| `DOOT_*` environment variables | `PIPEOTTER_*` |
| `doot.db` | `pipeotter.db` |
| `ghcr.io/logichuddle/doot-base` | `ghcr.io/logichuddle/pipeotter-base` |

- Nothing has been published, so there are no compatibility aliases.
- Local agents already made need new dependencies. To keep their history, rename `doot.db`.
- Older specs and plans use the new name too, as the owner asked.
- Package `repository` links must match the renamed repo; npm trusted publishing checks this.
- The owner creates the npm organisation `pipeotter`. If it can't be created, the three inner
  packages become `@logichuddle/pipeotter-*`.

PR #6 merges first, so the rename does not conflict with it.

## Part 2: pipelines

### Project folder

```text
my-project/
├── package.json
├── pipeotter.config.mjs          optional: host, port
├── agents/
│   ├── researcher/AGENT.md       an agent can be just this one file
│   └── writer/AGENT.md
├── pipelines/
│   └── reel-script.yaml
└── data/                         run history, created automatically
```

A folder with `pipelines/` is a project. A folder with `AGENT.md` is a single agent and works
as it does today.

### Pipeline file

```yaml
name: reel-script
description: Turns a topic into a finished reel script
input:
  topic: What the reel is about
steps:
  - id: research
    agent: researcher
    ask: "Find five surprising facts about {{input.topic}}"
  - id: script
    agent: writer
    ask: "Write a 30-second reel script from these facts: {{steps.research.output}}"
output: "{{steps.script.output}}"
```

Steps run from top to bottom. Each one names an agent and exactly one kind of work:

| Kind | Meaning |
|---|---|
| `ask: text` | The agent answers directly, without tools |
| `skill: name` and `task: text` | The agent uses one of its skills, with tools and checks |
| `workflow: name` and `input: {...}` | The agent runs one of its workflows |

- `{{input.x}}` and `{{steps.id.output}}` insert earlier values. A workflow's object output can
  be read deeper, such as `{{steps.video.output.file}}`. There are no expressions or code.
- A value that is only one reference keeps its type; inside longer text it becomes text.
- For `ask` and `skill`, the step output is the answer text.
- `files: [research]` copies that step's files into this step's folder first. If two files have
  the same name, the step fails with a clear message.
- All inputs are required text in A.
- `validate` reports unknown agents, skills and workflows, duplicate ids, and references to
  later or missing steps, before any money is spent.

### How a run works

```text
input -> pipeline runner -> researcher -> writer -> output
              |
              +-> data/pipeotter.db (status and result of every step)
```

- Everything runs in one process. Each agent starts through the existing
  `start({ listen: false })` and keeps its own queue, history and run folders.
- The runner submits a normal agent run for each step, waits for it, saves the output and
  starts the next. The engine inside an agent does not change.
- Two small runtime additions: a `pipeline` run source, and an optional run id chosen by the
  caller. The id is saved and files are copied before the run starts, so a restart finds the
  same run instead of paying for it twice.
- One pipeline run is active at a time; others wait in a queue.
- If a step fails or reaches a limit, the pipeline stops there. **Retry** starts a new run of
  that step and reuses earlier outputs. It uses the pipeline definition saved with the run, so
  later file edits affect only new runs.
- If a step asks for sign-off or an answer, the pipeline shows as waiting. The reply goes to
  that agent run. Nothing is pre-approved, except the tools that the pipeline names under
  `allow` (added later, see `2027-01-02-schedules-design.md`).
- Cost limits stay per agent run (default $5), so three steps could reach about $15. The screen
  shows the total. A whole-pipeline limit can come later.

### Screen

```text
+----------------------------------------------------------------+
| Pipeotter                                                      |
+--------------+-------------------------------------------------+
| PIPELINES    | reel-script                                     |
| reel-script  | Topic [ Why octopuses have 3 hearts   ] [Run]   |
|              |                                                 |
| RECENT RUNS  | [1 research  done] -> [2 script  running]       |
| 10:42 running|                                                 |
| 10:15 done   | STEP 1: research                 12s    $0.03   |
| 09:58 failed | Input   Find five surprising facts about...     |
|              | Output  1. Two hearts serve the gills...        |
|              |-------------------------------------------------|
|              | RESULT  (appears here when finished)            |
+--------------+-------------------------------------------------+
```

- One plain HTML page with no build step, like the current chat page, with live updates.
- Selecting a step shows its input, output, activity, cost, errors and files. Sign-off and
  Retry buttons appear when needed.
- Images, audio and MP4 files preview in the page. Every other file type only downloads, so a
  file written by an agent can't run as a page.
- It listens on `127.0.0.1` by default. There is no login, so it must not be put on a public
  address.

### Commands

| Command | Does |
|---|---|
| `npm create pipeotter my-project` | Makes a project with the two-agent example above |
| `npm create pipeotter my-agent -- --agent` | Makes a single agent, as today |
| `pipeotter dev` / `start` | Opens the project or agent; `dev` reloads on changes |
| `pipeotter run reel-script --input file.json` | Runs a pipeline in the terminal |
| `pipeotter new agent <name>` / `new pipeline <name>` | Adds one to the project |
| `pipeotter validate` | Checks all agents and pipelines |

## Approaches

**Overall product:** files plus a watching screen (A), an on-screen step list (B), or a canvas
(C). The owner picked A first, then B, then C.

**How agents are linked** (my recommendation, for the owner to confirm with this document):

1. **A small runner above the existing agents, in one process. Recommended.** Reuses the
   queue, limits, sign-offs and history. One crash stops all agents, but runs resume.
2. **A separate server per agent, linked over HTTP.** Better isolation, but many ports and
   processes: the heaviness we want to avoid.
3. **Merge all agents into one engine run.** One history, but it changes the core and mixes
   agents' tools and permissions.

**Pipeline format:** YAML rather than JavaScript, because a screen can safely edit it later.
The `yaml` library (ISC licence) can keep comments when it does.

## Testing

- Pipeline parsing, references and every validation error.
- Mock-brain runs: success, failure, limit reached, sign-off, retry, and restart mid-step.
- File copying: name clashes, and links that point outside the folder.
- Page routes: path escape attempts, and seeking within MP4 files.
- Packed-install check for both `npm create pipeotter` forms.
- One live Claude run of `reel-script`, started by hand.

## Order of work

1. Merge PR #6. Done.
2. Rename the code and packages (Part 1), as its own PR.
3. Build pipelines and the screen (Part 2), as its own PR.
4. Publish 0.1.0 to npm, following `docs/releasing.md`.
5. Build the reel video step with MoneyPrinterTurbo, as a separate design.

## Left to the builder

File layout inside the packages, route names, database columns, and the page's visual details.
