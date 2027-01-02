# Create a pipeline with Claude: design

**Status:** Approved by the owner on 2027-01-02. Revised the same day, after pull request #9 merged.

**What #9 already added:** the page can draft a pipeline from one description and edit steps, and
`dev` takes in new pipelines and agents without a restart. So Part 2 is done. The command in Part 1
is still needed for a real back-and-forth, and for pipelines that need tools, skills or workflows,
which a draft on the page can't make.

Items marked *(my call)* were not discussed with the owner. They are proposals to check.

## Intent

The owner wants one project that holds many pipelines. A command starts Claude, which discusses
a new pipeline with them and builds it. The pipeline then appears on the Pipeotter page, where
they run it and look back at any of its runs.

Creating projects, running pipelines and saving runs already work. This design adds the rest.

## The flow

```text
Terminal 1                          Terminal 2
pipeotter create my-project
cd my-project
pipeotter dev  -> opens the page    pipeotter new pipeline
                                      Claude asks what you want
                                      you agree on the steps
                                      Claude writes and checks the files
      the pipeline appears  <---------
      press Run, open any past run
```

## Goals

1. `pipeotter new pipeline` starts a conversation that ends in a valid pipeline.
2. A new pipeline appears on an open page without interrupting running work.
3. Selecting a pipeline shows only its own runs, including old ones.
4. Different pipelines run at the same time.

## Non-goals

- Chatting with Claude on the page. The owner chose the terminal.
- Changing how the page drafts or edits pipelines.
- Changing the pipeline file format.

## Anti-goals

- Claude writes files before the owner has agreed to the steps.
- A half-written pipeline takes down the page or a running pipeline.
- Creating a pipeline starts a paid pipeline run without the owner pressing Run.

## Approaches

| Approach | Trade-off |
|---|---|
| **1. Start Claude Code in the project, with Pipeotter instructions. Picked by the owner.** | Questions, file editing and approvals already exist. We don't control how it looks |
| 2. Our own chat in the terminal | Full control, but rebuilds what Claude Code has |
| 3. A Claude skill in each project | Least work, but not a Pipeotter command, and old projects keep old instructions |

## Part 1: the command

| Command | Does |
|---|---|
| `pipeotter new pipeline` | Starts Claude to create a pipeline |
| `pipeotter new pipeline <name>` | The same, with the name already chosen |
| `pipeotter new pipeline <name> --blank` | Writes the example file, as `new pipeline <name>` does today *(my call)* |

- It starts the installed `claude` in the project folder as a normal interactive session, using
  the owner's login and settings. Changes need approval as that setup requires.
- The instructions ship inside the `pipeotter` package, so each project gets the ones that match
  its installed version. They are added to Claude Code's own, not put in their place.
- Outside a project, without `claude`, or without an interactive terminal, it stops with one
  clear line. The last two mention `--blank`.
- It works whether or not `dev` is open.

The instructions tell Claude to:

1. Read the existing agents and pipelines, and reuse an agent when it fits.
2. Ask one question at a time: what goes in, what comes out, and what happens between.
3. Show the steps as a short list and wait for a yes before writing any file.
4. Use `ask` when a step only thinks and writes, and `check` or `approve` where work needs a second
   look or the owner's yes. Add a skill, tool or workflow only when a step
   must reach a website, a file or another program.
5. Mark tools that post, send, pay or delete as irreversible, so runs ask for sign-off.
6. Never ask for a password or key in the chat. Name the environment variable to set instead.
7. Write new agents first and the pipeline file last. Ask before changing an existing agent,
   because other pipelines may use it.
8. Run `pipeotter validate` and fix what it reports.
9. Finish by saying what was made, and that **Run** on the page uses the Claude account. Never
   start a pipeline run itself.

They also hold the pipeline format and a short example of each kind of step, skill, tool and
workflow. A test validates these examples, so they can't drift from the real format.

When Claude closes, the command runs `validate` itself and prints the new pipelines or the
remaining problems. Its exit code follows that result *(my call)*.

## Part 2: no restart for a new pipeline (done in #9)

`dev` takes in changed pipelines, `AGENT.md` and `SKILL.md` files while it runs, and keeps the last
version that worked when a file has a mistake. It still restarts for code, such as a new tool, and
for settings. Claude therefore warns before it writes code, so the owner can let a run finish first.

## Part 3: history for each pipeline

```text
+------------------+---------------------------------------+
| PIPELINES        |  blog-post                            |
|  reel-script     |  Topic [                    ] [Run]   |
| >blog-post       |                                       |
|                  |  [1 outline] -> [2 draft]             |
| RUNS: blog-post  |                                       |
|  2 Jan 10:42 done|                                       |
|  1 Jan 18:05 done|                                       |
|  Show older      |                                       |
+------------------+---------------------------------------+
```

- The list shows the selected pipeline's runs, newest first, 50 at a time, with **Show older**.
- Opening a run selects its pipeline and keeps that list in place.
- A pipeline needing attention still shows that next to its name, whichever one is selected.
- Runs of a removed pipeline stay saved. Such pipelines appear under **Removed**, where their
  runs can be opened but not started *(my call)*.
- The filter is done by the server, so old runs of a rarely used pipeline are always found.

## Part 4: runs at the same time

Changed on 2027-01-02, after the owner tried the command: runs of the same pipeline may now
overlap too, so that one pipeline can work on several inputs together.

- Up to three runs work at once, of different pipelines or of the same one, and the rest wait
  in line in the order they were started. This limits how fast money is spent. `maxActive` in
  `pipeotter.config.mjs` changes it.
- A run in which every open step waits for the owner doesn't count toward the three. When
  answered it does not wait for a place again, even if that briefly makes four. Its next step may
  still wait for its agent.
- An agent does as many steps at once as `maxActive` allows, and never fewer than its default of
  two. An agent whose own `agent.config.mjs` sets `runs.concurrency` keeps that number.
- A step waiting for its agent shows as in line, not as working.
- Answers, sign-offs, stopping, retries, saving and restarts work for each run separately. After a
  restart, every run that had started goes on at once without paying twice for finished steps,
  even if that is more than `maxActive`. Runs that were in line stay in line.
- Tools that write outside their step's folder can now run at the same time as themselves. The
  guide for Claude says so.

## Testing

- Command: a stand-in `claude` program checks the folder, instructions, name, missing program,
  missing terminal, `--blank`, and the check at the end.
- Every example in the instructions passes `validate`.
- History: filtering, **Show older**, runs that arrive while paging, and removed pipelines.
- Running together: two pipelines overlap, and so do two runs of one pipeline, the limit holds,
  answers reach the right run, and a restart continues several runs.
- By hand, with the owner's approval because it costs money: one real conversation that creates
  a pipeline, and one run of it.

## Order of work

Each part is its own pull request and is useful alone:

1. The command.
2. History for each pipeline.
3. Pipelines at the same time.

The README and the new-project README are updated with each part.

## Left to the builder

The wording of the instructions, how files are watched, route names, database indexes, and the
page's visual details, in the style of the connected-cards page.
