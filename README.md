# Pipeotter

Pipeotter links AI agents together. You give it an input, it flows through your agents one after the other, and a finished result comes out. You watch every step on a page in your browser.

```text
topic -> researcher -> writer -> reel script
```

*Pipe* is the pipeline. The *otter* is the one who connects it together. Agents and pipelines are plain files in a folder, and everything runs on your own computer. Made by LogicHuddle.

## What you need

- **Node 22.13 or newer.** Check with `node -v`. Get it from [nodejs.org](https://nodejs.org).
- **Git**, to download Pipeotter.
- **Claude Code**, the `claude` command. Install it with `npm install -g @anthropic-ai/claude-code`.
- **A Claude login or a key.** Run `claude` once and log in. Or set `CLAUDE_CODE_OAUTH_TOKEN` or `ANTHROPIC_API_KEY` in your terminal.

**Running is not free.** Every run uses your Claude account, so it costs money or uses up part of your plan. The page shows the cost of each step and of the whole run. Installing, checking and looking around are free.

## Create your first pipeline

Pipeotter is not on npm yet, so you make your project from a copy of this repo. Paste these into a terminal:

```sh
git clone https://github.com/LogicHuddle/Pipeotter.git
cd Pipeotter
npm install
node scripts/local-agent.mjs create my-project --dir ..
```

You can ignore a notice from npm about vulnerabilities. Wait until you see `Ready`.

This makes a folder `my-project` next to the `Pipeotter` folder, with everything installed. Keep the `Pipeotter` folder: your project is installed from it.

Go to your project and check your setup:

```sh
cd ../my-project
npx pipeotter doctor
```

Each line should start with ✓. There is one exception: if you logged in with `claude`, the line `CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY is not set` shows ✗. That is fine, because `doctor` cannot see a login.

Now start it:

```sh
npx pipeotter dev
```

1. Open the address it prints, usually <http://127.0.0.1:3000>.
2. Type a topic, such as `Why octopuses have three hearts`, and press **Run**.
3. Watch the two cards work, one after the other. Then press **Read the result**.

Click a card to see what the agent wrote, what it was asked and what it was given. Scroll or pinch over the pipeline to zoom in and out, and drag the background to move around.

Press Ctrl+C in the terminal to stop. Your runs are kept, and a run that was not finished goes on the next time you start.

The starter researcher has no web access. It works from what the AI model already knows, and that can be wrong or out of date. To let it look things up, click its card, then **Edit**, **Edit this agent** and **May search the web and open pages**. Check the facts before you use a script either way.

### If something goes wrong

- **The address is already in use** (`EADDRINUSE`): another program uses port 3000. Press Ctrl+C. Make a file `pipeotter.config.mjs` in your project with this line, then start again:

  ```js
  export default { port: 3100 };
  ```

  A single agent has this setting in its `agent.config.mjs`.

- **A step failed:** select it on the page to see why. **Retry from this step** runs it again. Steps that are done are not run or paid for again.
- **"This project is already open":** only one Pipeotter can open a project at a time. Press Ctrl+C and use the one that is open, or stop that one first.

## Make a new pipeline

Press **New pipeline** on the page. There are three ways to start:

- **Describe the job.** Claude drafts the steps and the agents. This uses your Claude account, and the page shows what it cost. Read the draft, change its name, ask for another one, or discard it.
- **Use an example:** `reel-content` goes from a niche to a script, a shot list and posts to paste. `reel-review` learns from the numbers of a reel. `ai-news-article` finds a story and writes about it.
- **Build it yourself,** starting with one step.

Nothing is saved until you press **Save pipeline**, and saving runs nothing. **Undo** takes back the pipeline with the agents that came with it. Agents you already have are used as they are.

A draft can only think, write, check and use the web. For posting, making a video or anything else outside, an agent needs a tool or a workflow, which is code.

**In a terminal:** to have Claude write that code too, open a second terminal in your project and run:

```sh
npx pipeotter new pipeline
```

Claude Code opens, discusses the pipeline with you and builds it, with its tools if it needs any. It uses your Claude account, and asks for your approval as your Claude Code setup requires. Type `/exit` when you are done. The command then checks your project and names the new pipeline. While `dev` is open, the pipeline appears on the page by itself. `dev` restarts when code is added, so the steps that are working at that moment are paid for again.

## Change your project

```text
my-project/
  agents/
    researcher/AGENT.md     who the agent is and its rules, in plain English
    writer/AGENT.md
  pipelines/
    reel-script.yaml        the steps
  data/                     your runs and their files, made on the first start
```

**On the page:** click a card to change that step, or use **Add step**, **Settings** and **New pipeline**. Every change is checked before it is saved to these files, your comments in them stay, and **Undo** takes back the last changes until Pipeotter stops. **Edit this agent** changes an agent for every pipeline that uses it, and turns its web access on or off. In the file that is the line `web: true`. The page never changes code.

**In an editor:** edit an `AGENT.md` to change how an agent works. To add an agent or a pipeline:

```sh
npx pipeotter new agent editor
npx pipeotter new pipeline my-pipeline --blank
```

Each command makes a file with example text and prints where it is. Open the file and write your own text in it. Then check your project:

```sh
npx pipeotter validate
```

`validate` finds mistakes, such as a misspelled agent, before you spend anything. While `dev` is open, it takes in changed pipelines, `AGENT.md` and `SKILL.md` files by itself. A run that has started keeps its steps. If a file has a mistake, the page says so and goes on with the last version that worked.

After a change to code or settings, `dev` starts again. Save those between runs: for every step that is working at that moment, the last question to Claude is asked, and paid for, again.

### Change a run

On the page, **Stop** ends a run where it is, and **Continue** goes on from there. In a run that has ended, open a step to:

- run only this step again, or everything from here on,
- edit its output, or write it yourself,
- go back to an older version of its output. The last 10 are kept.

Steps that used something you changed are marked as out of date. **Run them again** runs those and the steps that use them, and leaves the rest. If you changed the pipeline since, **Use the new steps here** brings the new steps into the old run.

### Several runs at once

Up to three runs work at the same time, also several of one pipeline. The rest wait in line. A run that only waits for you does not count, and once you answer it does not wait for a place again, even if three others are working. Its next step may still wait in line for its agent. Money is then spent faster: three runs at once spend about three times as fast as one.

To change the number, from 1 to 20, put `maxActive` in `pipeotter.config.mjs` in your project:

```js
export default { maxActive: 1 };
```

Each agent then works on as many steps at once as that number, and at least on two. An agent that sets `runs.concurrency` in its `agent.config.mjs` keeps to its own number, and a step that has to wait for its agent shows **In line**.

### The pipeline file

This is `pipelines/reel-script.yaml`:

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

- `name` is the same as the file name.
- `input` lists what the page asks for. Each one is text and must be filled in.
- `steps` run from top to bottom. Each has its own `id`, and `agent` is a folder name in `agents/`.
- `{{input.topic}}` puts in what you typed. `{{steps.research.output}}` puts in the result of an earlier step. Keep text with `{{ }}` in quotes.
- `output` is the final result. Without it, you get the result of the last step.

Three more lines are only for how a step looks on the page. You can leave them out:

```yaml
  - id: script
    agent: writer
    stage: Write it              # starts a new group of cards with this title
    icon: pen
    summary: Writes the script   # shown on the card instead of the agent's name
```

`icon` is one of `spark`, `search`, `pen`, `shield`, `tap`, `flag`, `map`, `quote`, `film`, `image`, `mic`, `chat`, `eye`, `chart`, `globe`, `play`, `book`, `list`, `heart`, `bug`, `refresh` or `check`.

Names and step ids use small letters, digits and `-`, and start with a letter.

Each step does exactly one kind of work:

| In the step | What the agent does |
|---|---|
| `ask: "..."` | Answers directly. It has no tools. It can use the web only if that is on for the agent. |
| `skill: name` and `task: "..."` | Uses one of its skills, with the tools that skill lists. |
| `workflow: name` and `input: {...}` | Runs one of its workflows, a fixed procedure written in code. |
| `check: "..."` | Looks at the work of earlier steps as the reviewer and lets it pass, or not. It too can use the web only if that is on for the agent. |
| `approve: "..."` | Nothing: this step has no agent. It shows you the text and waits for your yes. Claude adds one only when you ask for it. |

To give an agent a skill, a tool or a workflow, name its folder:

```sh
npx pipeotter new skill fact-check --dir agents/researcher
```

This too makes a file for you to fill in.

### A doer and a reviewer

Add `review: true` to a step with `ask` or `skill`, or switch on **A reviewer checks the work** on the page:

```yaml
  - id: script
    agent: writer
    ask: "Write a script about {{input.topic}}"
    review: true
```

The agent now has two roles. The doer does the work. Then the reviewer, in a fresh call, passes it or sends it back with notes. It gets the agent's own instructions, the task with your answers and earlier notes, and the work. It can use the web if that is on for the agent. The doer works again with those notes, at most twice. If the third try does not pass either, the step stops, and you can retry it or accept the work anyway.

The card shows both roles, their models and how far they are. The details of the step list every round under **Reviews**: what the reviewer said, and the work it sent back.

- Each review is one more paid call to Claude. A step that is sent back twice costs three tries and three reviews instead of one try. The cost of the step includes them.
- The reviewer does not get the files of the step.
- Each try starts in a new folder, so the doer has to make its own files again. The files of the steps named in `files` are there for every try.
- A skill with a tool that cannot be undone cannot have a review, because doing the work again would use that tool again.
- Use a `check` step instead when something other than one step has to be judged, or when another agent should judge it.

**Which model does what.** Each `AGENT.md` names the models of its agent at the top:

```yaml
brains:
  maker: claude-code/opus      # the doer
  checker: claude-code/opus    # the reviewer, and every check step
  fast: claude-code/haiku      # small side jobs, such as shortening long results
```

New agents use Opus for both roles. In Pipeotter's price table Opus costs 5 times as much as Sonnet. To spend less, open `agents/<name>/AGENT.md` in an editor and write `claude-code/sonnet` instead. While `dev` is open, a change counts from the next agent run. With `start`, it counts after a restart. Agents you already have keep their models; one without these lines uses Sonnet as the doer and Opus as the reviewer.

### Checks, approvals and steps side by side

```yaml
  - id: facts
    agent: researcher
    ask: "Find facts about {{input.topic}}"
    may_ask: true          # may stop and ask you for something that is missing
  - id: jokes
    agent: writer
    beside: true           # runs at the same time as the step before it
    ask: "Write jokes about {{input.topic}}"
  - id: script
    agent: writer
    ask: "Write a script from {{steps.facts.output}} and {{steps.jokes.output}}"
  - id: review
    agent: researcher
    check: "Is every fact in this script right? {{steps.script.output}}"
    back_to: script        # if not, script does its work again with the notes
    tries: 2               # at most this often, 1 to 3
  - id: ok
    approve: "{{steps.script.output}}"
    back_to: script        # your notes go there when you say no
```

- Without `back_to`, a check that does not pass, or your no, stops the run. You can then retry the step, or accept the work anyway.
- `back_to` names an earlier step with `ask` or `skill`. The steps between the two that use its work run again too.
- Steps side by side cannot use each other's results. If one fails, the others still finish.
- `may_ask` goes with `ask` only.

A step can also use files that earlier steps made. Add `files: [research]` to copy the files of the step `research` into this step's folder first.

- A step's folder includes the files that were copied into it. After a step with `files: [research]`, the files of `research` come along with that step's own.
- The same file may come from two steps. Two different files with one name stop the step.
- Long tool results that Pipeotter saved for the agent are not copied. They have names like `results/1:0:search.json`, or 32 letters and digits. Your own files in `results/` are copied.

### Run on a schedule

A pipeline can start by itself at set times. Add `schedule` at the end of its file, or ask for it when Claude builds the pipeline with `npx pipeotter new pipeline`:

```yaml
schedule:
  - cron: "0 9 * * 1-5"        # minute, hour, day, month, weekday: 9:00 on workdays
    timezone: Asia/Kolkata     # left out: the time zone of your computer
    input:
      topic: Something new about octopuses
```

Each entry starts one run at its times. Its `input` must fill everything the pipeline asks for. The page shows the next run in the local time of your browser, and a run that a schedule started says so. **Pause schedule** stops the times and **Resume schedule** lets them go on. Your file stays as it is, and a pause also lasts over a restart. The times themselves are changed in the file, not on the page.

If two entries fall in the same minute, only one of them starts a run. Leave enough time between entries for the run before to finish, or the later one is skipped. `npx pipeotter validate` warns when two entries have the same `cron` and `timezone`.

- Schedules work only while `pipeotter dev` or `pipeotter start` is open and the computer is awake. Missed times are not made up, and `pipeotter run` starts no schedule.
- A time is skipped while the last scheduled run of that pipeline is not finished, also when it waits for you. The page says which time was skipped last, and why.
- Each run uses your Claude account, also when you are not there.
- With `dev`, a changed file counts at once. If a changed pipeline, `AGENT.md` or `SKILL.md` has a problem, only the schedules it concerns rest. Until the problem is fixed, no change is taken in, so the schedule of another pipeline that you change meanwhile rests too. A change to code or settings restarts `dev`, and if any file has a problem then, nothing starts, so no schedule runs either. With `start`, a file that you changed in an editor counts only after a restart, and that includes its schedule.
- A pause belongs to the name of the pipeline. If you rename the file, the schedule starts unpaused.
- On the page, an input that you rename or remove changes in the schedule too. A copy of a pipeline starts without `schedule` and `allow`.

### Let a tool run without asking

A tool that cannot be undone, such as one that posts a message, makes a run wait for your sign-off. To let a pipeline finish without you, name the tool under `allow` in its file:

```yaml
allow: [post-message]
```

Every run of this pipeline may then use `post-message` as often as its steps do, whoever started the run, and nobody looks at what is sent. What Claude wrote goes out as it is, and a tool can run a second time after a retry or a restart. So allow only a tool that may be wrong or run twice without much harm.

- There is no word for all tools: every other tool that cannot be undone still asks. `npx pipeotter validate` warns when a scheduled run will wait for you.
- A name covers every tool of that name in any step, also that of another agent. When a step that you add or change on the page can use one of them, the page says so.
- A run keeps the list that its pipeline had when it started.
- On the page, you cannot delete the last step that uses an allowed tool. Take the tool out of `allow` in the file first.

Read [SAFETY.md](SAFETY.md) before you use `allow`.

### Spending limits

Each step stops when it reaches about $5. This is per step, not for the whole run: three steps could reach about $15. Retrying a step starts its limits again, and so does each time a check or you send it back, or it asks you something. In a step with `review: true`, every try and every review has its own limit, so it could reach about $30. To lower the limit for one agent, make a file `agents/writer/agent.config.mjs`:

```js
export default { caps: { maxCostUsd: 1 } };
```

Two more limits stop a step that goes on for too long: `maxIterations`, 25 main calls to Claude, and `maxTokens`, 500,000 tokens (the units Claude counts text in). You can change them in the same place.

A step also has a time limit of about 10 minutes. The time it waits for your sign-off or answer does not count. To allow an hour, add `timeoutMs: 3600000` next to `maxCostUsd`.

### Run from the terminal

Stop `dev` first. While it is open, start runs on the page instead.

```sh
echo '{ "topic": "Why octopuses have three hearts" }' > topic.json
npx pipeotter run reel-script --input topic.json
```

The result is printed as one line of JSON.

- A run that needs your approval or an answer stops there and is left unfinished. `--yes` never approves it.
- If you press Ctrl+C, the run is left unfinished. `npx pipeotter start` continues it.
- `run` does not start while an earlier run is unfinished. Open it with `npx pipeotter start` first.
- The history is on the page. `pipeotter runs` is only for single agents.

`npx pipeotter start` opens the same page as `dev`, but does not restart when you change files.

## Update Pipeotter

In the `Pipeotter` folder:

```sh
git pull
npm install
node scripts/local-agent.mjs update --dir ../my-project
```

## Create a single agent

If you do not need a pipeline, you can make one agent and chat with it on the page. In the `Pipeotter` folder:

```sh
node scripts/local-agent.mjs create my-agent --agent --dir ..
cd ../my-agent
npx pipeotter doctor
npx pipeotter dev
```

A new agent has an `AGENT.md` and four folders:

- `tools/`: code the agent can call
- `skills/`: reusable instructions
- `workflows/`: fixed procedures with several steps
- `trials/`: tests that check the agent behaves

An agent inside a project can have the same folders, but no schedules. There, the pipeline has the [schedule](#run-on-a-schedule).

### Bench cleanup and scheduled runs

`bench.keepDays` and `schedules` live in the agent's `agent.config.mjs`. Schedules work only for a single agent. Pipeotter refuses to start a project in which an agent has them, because nobody would see those runs on the page.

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

`bench.keepDays` works in a project too. There it decides how long the files of a step are kept.

## Later: with npm

**These commands do not work yet.** Once the packages are on npm, you will not need a copy of this repo. You install Pipeotter once:

```sh
npm install -g pipeotter
```

Then, for each new project:

```sh
pipeotter create my-project
cd my-project
pipeotter dev
```

`create` also installs the project. For a single agent, use `pipeotter create my-agent --agent`. In all the commands above you can then type `pipeotter` instead of `npx pipeotter`.

If the first command stops with a permissions error (`EACCES`), skip it. Use `npx pipeotter create my-project`, and keep typing `npx pipeotter` in your project.

Each project keeps its own version of Pipeotter, and `pipeotter` uses that one. Updating the one on your computer changes no project.

## Stay safe

The page has no login, so keep it on your own computer. It refuses requests from other websites and to unknown host names; behind a proxy or tunnel, set `PIPEOTTER_ALLOWED_HOSTS` to the name you use. Read [SAFETY.md](SAFETY.md) before you give an agent real access.
