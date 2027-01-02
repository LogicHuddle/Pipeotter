# Safety rules

1. A tool with `reversible: false` needs sign-off; no sign-off handler
   configured means denied, never allowed.

   Tests: `irreversible without signoff handler is denied`, `policy signoff requires sign-off`, `rehearsal never calls run`

2. Gate order: lockdown (irreversible tools) → per-tool policy override →
   reversibility → default policy. A per-tool `allow` cannot defeat lockdown.

   Tests: `lockdown beats per-tool allow`, `reversible tools run under lockdown`, `per-tool allow skips signoff`, `policy signoff requires sign-off`, `policy deny`, `defaultPolicy deny`, `explicit allow overrides defaultPolicy deny`

3. Denials are values, not exceptions:
   `{ ok: false, error: 'gate_denied', reason }` with reasons
   `policy_denied`, `signoff_denied`, `lockdown`, `rehearsal`,
   `outside_bench`, `invalid_input`. The maker sees the denial and explains or
   re-plans.

   Tests: `irreversible without signoff handler is denied`, `only exact 'signed' permits`, `lockdown beats per-tool allow`, `policy deny`, `defaultPolicy deny`, `invalid args → invalid_input, run not called`, `outside_bench for ../ and absolute paths in nested args`, `rehearsal never calls run`, `tool throwing → tool_error value (no throw)`

4. The sign-off handler receives the tool and its exact arguments; only the
   exact value `'signed'` permits.

   Tests: `signoff receives tool name and parsed args`, `only exact 'signed' permits`

5. Tool inputs are validated against `inputSchema` before running.

   Tests: `invalid args → invalid_input, run not called`

6. A skill or workflow sees only the tools it lists.

   Tests: `skill uses missing tool`, `workflow uses missing tool`

7. Tools must never execute files from the bench: the bench holds what the
   brain and the outside world wrote, so a tool that runs it runs untrusted
   code. A schedule may pre-approve tools (`preapprove: ['write-note']` or
   `'all'`); pre-approval covers only the listed tools of that schedule's own
   runs (`source: 'schedule'`). Chat, API, CLI and MCP runs always ask, a tool
   added to the workflow later is not pre-approved unless listed or `'all'`,
   and lockdown and `deny` policies always win. Pre-approved sign-offs are
   recorded as `signoff` events with `preapproved: true` and the schedule
   name. `pipeotter validate` warns when a pre-approved tool runs commands.

   Tests: `scheduled run with preapprove write-note does not wait and records preapproved`, `'all' pre-approves every irreversible tool`, `tool not listed still waits`, `lockdown beats preapprove`, `deny policy beats preapprove`, `same workflow from chat/api still waits`, `schedule for another workflow does not pre-approve`, `pre-approved tool that runs commands warns`

## Pipelines

8. In a pipeline, the output of one agent becomes the input of the next. Text
   that an agent read on the web or in a file can contain instructions, and
   those can try to steer the later steps too. Treat every step after one that
   reads outside text as reading outside text itself. Give each agent only the
   tools it needs, and read what you sign off.

9. A pipeline pre-approves only the tools that you name under `allow` in its
   file, such as `allow: [post-message]`, and only for runs of that pipeline,
   whoever starts them. There is no `all`. The gates above apply inside every
   step: any other tool that needs sign-off makes the pipeline wait, and
   lockdown and `deny` policies always win. An `approve` step is only a stop in
   the pipeline: a yes there signs off no tool.

   A name under `allow` covers every tool of that name in any step of the
   pipeline: also that of another agent, which may do something else, and also
   in steps that you add later. Look at `allow` again when you change the steps.
   When a step that you add or change on the page can use such a tool, the page
   says so after saving.

   A run keeps the list that its pipeline had when it started, also over a
   restart. Taking a tool out of `allow` does not reach runs that were started
   before: when you run a step of such a run again, the tool still does not
   ask. **Use the new steps here** takes the permission away from an ended run:
   it may then use only the tools that are on both lists. A copy that you make of a pipeline
   on the page starts without `allow` and `schedule`. Nothing sent with a run,
   and no text of an agent, can add to it. If Pipeotter cannot tell which
   pipeline run a tool is used for, it asks you. Pre-approved sign-offs are
   recorded as `signoff` events with `preapproved: true`. `pipeotter validate`
   reports a name that no step can use or that never asks, and warns when an
   allowed tool runs commands.

   Tests: `a sign-off makes the run wait until it is answered`, `an answer counts only for the question it was given to`, `a second click does not sign off the next question`, `with two questions open, an answer only counts for its own`, `a tool that the pipeline allows runs without waiting, from a workflow`, `a tool that the pipeline allows runs without waiting, from a skill`, `a pipeline run asks when the tool is not allowed or nobody can tell`, `only runs of a pipeline use what it allows`, `lockdown and a deny policy beat what a pipeline allows`, `only the current agent run of an unfinished pipeline run is allowed anything`, `a run uses the tools its pipeline allows without waiting`, `a step that runs again after a retry or a send-back still uses an allowed tool without waiting`, `a pipeline uses the tools in allow without asking, and nothing sent can add to them`, `after a restart an allowed tool goes on without asking, before the runner is there`, `a run keeps the allow list it started with, also over a restart`, `an allowed tool that runs commands warns`, `allow covers the tools of that name of every agent in the pipeline`, `an ended run that takes over its pipeline may only use what both lists allow`, `a copied pipeline asks before every tool again`, `says when a step that is added or changed can use an allowed tool that it could not use before`

10. Limits are per step, not per pipeline. Each step may cost up to its
    agent's `caps.maxCostUsd` (default $5), so three steps could reach about
    $15. `caps.maxTokens` (default 500,000) and `caps.maxIterations` (default
    25 main calls to Claude) stop a step that goes on for too long. Limits are
    checked after each call to Claude, so a step can end a little above them. A
    retry starts them again, and so does each time a check or a person sends
    work back. A check sends back at most 3 times by itself.

    A step with `review: true` makes up to 6 agent runs by itself: the work and
    its review, and both again at most twice. Each of these runs has its own
    limits, so the step can cost up to 6 times `caps.maxCostUsd`. If a later
    check or a person sends its work back, this starts again.

    There is also a time limit, `caps.timeoutMs` (default 10 minutes). Waiting
    for your sign-off or answer does not count towards it, and neither does a
    workflow's own plain code that runs beside an open question. Tool calls and
    calls to Claude always count, and the cost, token and call limits always
    apply.

    Tests: `reaching an agent limit fails the step`, `after two redos the step fails and can be accepted`, `work sent back by a later check is reviewed again with fresh rounds`, `a skill with a tool that cannot be undone has no review`

11. An agent in a project can't have schedules, and a project with one does not
    start. Runs that an agent starts by itself do not show on the project page,
    so nobody could watch them or sign them off. Schedules of an agent, and
    `preapprove`, work only for a single agent.

    A pipeline can have a `schedule`. Its runs show on the page like any other,
    and may use without asking only what `allow` names: every other tool that
    needs sign-off makes them wait for you, and `pipeotter validate` warns of it.
    While the last scheduled run is unfinished, no other one starts by itself.

    Tests: `an agent with schedules is a problem in a project`, `an agent with a schedule is refused in a project`, `a schedule starts runs, and can be paused and resumed, also over a restart`, `a scheduled pipeline that will wait for a person warns`, `a time is skipped while the last scheduled run is unfinished, also after a restart`

12. An agent can use the web only with `web: true` in its `AGENT.md`, and it is
    off unless you turn it on. It then searches and opens pages without asking
    you each time. What it asks for can contain anything it was given, and a
    page it opens can try to steer it. Do not turn it on for an agent that gets
    private text or works with private files.

    Tests: `an agent goes on the web only when it is switched on`, `the web tools are there, and allowed, only when asked for`

13. A pipeline drafted by Claude is only a proposal. Nothing is written before
    you save it. It can hold no code and name no tool, skill or workflow, and it
    cannot change an agent you have. Read which new agents may use the web.

    Tests: `a draft writes nothing until it is saved, and one undo takes all of it back`, `a draft cannot write anywhere else or hold anything else`

## Before you sign off

- **After a restart, check before you sign again.** If Pipeotter stops while an
  irreversible tool is running, the tool may already have done its work: the
  message may be sent, the post may be public. Pipeotter cannot know. After the
  restart it asks you to sign off the same action again, and the question does
  not say that it may be a repeat. Look at the real result first. If it is
  already done, choose **Deny**.
- **Some tools are repeated without asking.** A tool that a schedule
  pre-approves, that a pipeline names under `allow`, or that is set to `allow`
  under `gates.policies`, runs again after such a restart with no question. So
  does any tool marked `reversible: true`. Only pre-approve or allow a tool that
  is safe to run twice.
- **Stop cannot take back a tool that is already working.** No new tool starts
  after it, but the one that runs may still finish its work. Check the real
  result before you continue the run.
- **Do not rely on a check or a review alone.** Both are Claude reading text,
  and that text can be written to make it pass. Use `approve` or a tool with
  `reversible: false` before anything that matters. Such a tool stops the run
  only if the pipeline does not name it under `allow`.
- **Retry and running a step again start it from its beginning.** A retry keeps
  the work and asks the reviewer again only when just the review failed or gave
  no verdict, or when the run was stopped between the work and its review. If
  the step or what it uses has changed since, the work is done again in any
  case. Tools that already ran can then run again. Irreversible ones ask first,
  unless their policy is `allow` or the pipeline names them under `allow`.
  Check the real result before you sign again.
- **Ask for one sign-off at a time.** Two sign-offs asked at the same moment
  inside one workflow, such as with `Promise.all`, cannot both finish: the
  second question replaces the first, and the run gets stuck. In a workflow,
  `await` one tool that needs sign-off before you call the next.

## The page has no login

- The page and its API, and the MCP address of a single agent, have no login.
  Anyone who can reach them can start runs that cost money, read results and
  files, and sign off actions. In a project they can also change pipelines and
  the texts of agents and skills, but not tools, workflows or settings.
- By default they listen on `127.0.0.1`, which only this computer can reach.
  Any program or user on this computer can still use them.
- Two settings change that address: `host` in `pipeotter.config.mjs` (in
  `agent.config.mjs` for a single agent), and the environment variable
  `PIPEOTTER_HOST`, which wins over the file. With `0.0.0.0` every device on
  your network can reach the page.
- The `docker-compose.yml` of a new single agent sets `PIPEOTTER_HOST=0.0.0.0`
  and opens port 3000, so the page can be reached from your network. To keep it
  on your computer, change `"3000:3000"` to `"127.0.0.1:3000:3000"`.
- Never put the page on a public address.

Because there is no login, Pipeotter also keeps out other websites that you
have open in your browser:

- **Only known names.** While it listens on this computer only, it answers only
  requests to `localhost`, `127.0.0.1`, `[::1]` or your own `host` setting, with
  any port. Everything else gets 403 `host_not_allowed`. Otherwise a website
  could point its own name at your computer and use the page as if it were you.
- **Behind a proxy or a tunnel** the page has another name. Allow it with the
  environment variable `PIPEOTTER_ALLOWED_HOSTS`, such as
  `PIPEOTTER_ALLOWED_HOSTS=pipes.example.com`. Separate more names with commas.
  Wildcards such as `*.example.com` do not work. Anyone who can open that name
  can use the page, so the proxy needs a login of its own.
- **With `0.0.0.0` or a network address any name is accepted**, because
  Pipeotter cannot know the names that your network uses. The protection against
  a website that points its name at your computer is then off.
- **Starting, retrying, answering and signing off** never work from another
  website: 403 `origin_not_allowed`. Programs that are not a web page, such as
  `curl`, scripts and MCP clients, send no `Origin` and keep working.
- **No website can show the page inside its own**, to make you click something
  you do not see.

Tests: `the env given decides the host`, `every POST must be JSON`, `resolveConfig reads PIPEOTTER_HOST`, `a project refuses other host names on every route`, `a project accepts the names in PIPEOTTER_ALLOWED_HOSTS, and no wildcards`, `a project refuses changes from other websites`, `a project opened to the network accepts any host name, but no other website`, `a project forbids framing on every response`; the same five for `a single agent`
