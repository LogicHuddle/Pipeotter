# Schedules, and runs without approval: design

Date: 2027-01-02. Approved by the owner as part 3 of the plan "parallel runs, reviewer, schedules,
zoom". Points marked *(my call)* were settled while writing this down.

## Intent

The owner wants pipelines that start by themselves at set times and finish without waiting for a yes.

## In the pipeline file

```yaml
schedule:
  - cron: "0 9 * * 1-5"        # minute, hour, day, month, weekday
    timezone: Asia/Kolkata     # left out: the time zone of the computer
    input:
      topic: Something new about octopuses
allow: [post-message]
```

- Each entry of `schedule` starts one run at its times, with its own `input`. The input must fill
  every declared input, as on the page.
- `allow` names tools that the runs of this pipeline may use without asking, whoever starts them.
  Any other tool that cannot be undone still asks. A name must be a tool that one of the steps can
  use and that would ask; anything else is a problem that `validate` reports.
- Lockdown and a `deny` policy of an agent still win. Each use is recorded as allowed ahead of time.
- A run keeps the `allow` list its pipeline had when it started *(my call)*.

## Rules

- Schedules run only while `pipeotter dev` or `pipeotter start` is open and the computer is awake.
  Missed times are not made up. `pipeotter run` starts no schedule.
- A time is skipped while the last scheduled run of that pipeline is not finished. Runs started by
  hand do not count *(my call)*. The page says when a time was skipped.
- A scheduled run takes its place in line like any other and counts toward `maxActive`.
- The owner can pause and resume the schedule of a pipeline on the page. That is kept in `data/`,
  over restarts, and does not change the file *(my call)*.
- A changed file counts at once. While a pipeline is broken or gone, its schedule rests.
- `validate` warns when a scheduled pipeline has an `approve` step, `may_ask`, or a tool that will
  ask, as its runs then wait for a person *(my call)*.
- Agents in a project still cannot have schedules of their own.

## On the page

- The pipeline shows its next run in plain words and local time, such as "Next run: Mon 09:00", and
  a button **Pause schedule** or **Resume schedule**.
- A run that a schedule started says so in the run list and at its top.
- The times themselves are changed in the file or with Claude, not on the page *(my call)*.

## The guide for Claude, and drafts

- An `approve` step is added only when the person asks for one.
- Claude asks before it writes `allow`, names what each tool will do without asking, and never adds
  it by itself. Drafts made on the page never have `allow` or `schedule`.

## Safety

`SAFETY.md` rule 9 says that a pipeline never pre-approves anything. It becomes: only the tools in
`allow`, which the owner wrote in the file, and only for runs of that pipeline. `validate` warns when
an allowed tool runs commands, as it does for an agent's own schedules.
