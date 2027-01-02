# Doer and reviewer: design

Date: 2027-01-02. Approved by the owner as part 2 of the plan "parallel runs, reviewer, schedules,
zoom". Points marked *(my call)* were settled while writing this down.

## Intent

The owner wants work to be judged by a second agent role before it goes on, and wants to see on the
page who did the work, who reviewed it, and what was said. Today most steps have no reviewer, and a
`check` step is judged by the same model that does the work.

## What changes

- `review: true` on an `ask` or `skill` step. The **doer** works, then the **reviewer** of the same
  agent passes the work or sends it back with notes. The doer then works again with those notes.
- At most two redos. If the third work does not pass either, the step fails like a check that did
  not pass: the owner can accept it or retry.
- The doer uses the agent's `brains.maker` model, the reviewer its `brains.checker` model.
- A `check` step uses the `brains.checker` model instead of `brains.maker`. Its web access stays.
- The reviewer sees the task and the answer, not the files of the step *(my call)*.
- `review` is refused on a skill that lists a tool with `reversible: false`, because a redo would
  use that tool again *(my call)*.
- With `may_ask`, questions are settled before the review *(my call)*.
- If the reviewer's own call fails, a retry asks only the reviewer again, not the doer *(my call)*.
- New agents use Opus for both roles: the templates, agents made on the page, drafts and the guide
  write it into `AGENT.md`. Agents that exist keep their models, also those that name none.
- Each review adds a call to Claude. The cost of a step includes it.

## On the page

- The card of a reviewed step has a line for the doer and one for the reviewer, each with its model
  and its state: working, in line, waiting, passed, or sent back.
- The details have a part **Reviews**: every round with its verdict and reasons, newest first, and
  the work that was sent back.
- A `check` step says that the reviewer does it, with its model.
- The step editor has a switch **A reviewer checks the work** for `ask` and `skill`.

## Approaches

1. A review inside the step, as a second agent run of the same agent. **Chosen:** one key, one card,
   and it uses the queue, cost and restart rules that exist.
2. Add a `check` step by itself after each step: no new code, but it doubles the cards and still does
   not show who did what.
3. Review inside the agent's own work cycle: works for skills only, and its rounds are hard to show.

## Non-goals

Separate reviewer agents, a choice of the number of redos, and reviews of workflows, which are code.
