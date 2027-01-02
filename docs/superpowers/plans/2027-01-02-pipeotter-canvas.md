# Plan: the new Pipeotter screen (from Pipeotter.zip)

**Goal:** replace today's plain page with the zip's design: pipelines drawn as connected cards you can open, edit and run. Everything stays on your computer.

**What the zip is:** a working prototype that runs only inside claude.ai and saves there. I keep its look and behaviour, and connect it to our engine and your files.

**Starting point:** pull request #8 is merged, so I branch `feat/canvas` from the updated `main`. Each part below is its own pull request, and you can use the screen after each one.

## Part 1: See it
- Pipelines and recent runs on the left, stages of cards with lines in the middle, details of the chosen card on the right.
- Run, sign off, answer, retry, files and videos keep working. Time and cost are the real ones, not the prototype's estimates.
- Optional `stage`, `icon` and `summary` for each step in the pipeline file. Files without them still work.
- Fonts come with Pipeotter instead of from Google, so the page works offline.

## Part 2: Edit it
- Add, change, duplicate and delete steps and pipelines, with Undo. Edits are saved to `pipelines/*.yaml` and `AGENT.md`, and your comments in the YAML are kept.
- Every edit is checked before saving. If you changed the same file elsewhere, the page tells you instead of overwriting it.
- Saving must not restart a run in progress. The page can edit only pipelines, agent text and skill text, never tool code.

## Part 3: Control a run
- Stop a run. Run one step, or run from a step onwards. Edit an output and keep older versions.
- Mark steps as "Changed" when something they use has changed, and re-run only those.

## Part 4: New kinds of steps
- **Check:** passes, or sends work back with notes, up to 3 times. **Approval:** waits for your yes or sends it back.
- **Side by side:** steps in the same column run together. **Needs input:** an agent can pause and ask you.

## Part 5: Let Claude help
- "New pipeline": describe the job, Claude drafts the agents, and you review the draft before it is saved.
- Web search as a switch on each agent, off by default. The zip's longer reel and article pipelines become examples.

## Not included
- Posting to Instagram or YouTube, making the MP4, agents that write their own tools, and the zip's claude.ai share and comment buttons.

## Please decide
- **Shared agents:** if two pipelines use `writer`, editing its `AGENT.md` changes both. I suggest the card edits only that step's instructions, with a separate "Edit agent" that lists the pipelines it affects.
- **Logo:** the zip has an orange circle with one letter, which looks like the old Doot mark. Send me a new one, or I keep this for now.
- **Order:** I suggest the order above. Part 5 could move before Part 3 if easy creation matters more to you.

## How I will check it
- Automatic tests for every part, the full suite, and the real page in a browser at desktop and phone sizes, including keyboard use. Runs with real Claude only when you say yes.
