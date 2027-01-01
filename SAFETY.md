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
