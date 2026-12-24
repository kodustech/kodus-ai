# Probe roles

A route behind a credential tests nothing until the probe carries it. A role is
that credential, declared by name in the recipe and filled in by the worker at
run time, so the planner can reach the route and the value never leaves the
worker.

## Declared in the recipe

`.kodus/workspace.yaml`, top-level `roles:` (the TS definition is `RecipeSchema`
in `libs/runtime/protocol/recipe.ts`; `recipe.schema.json` is generated from it):

```yaml
roles:
  admin:
    header: X-Admin-Token      # the header the route reads
    service: app               # the compose service whose environment holds the value
    env: ADMIN_TOKEN           # that service's environment variable: the name, never the value
  api-user:
    header: Authorization
    scheme: Bearer             # optional: put before the value with one space
    service: app
    env: API_TOKEN
```

- Role name: `^[a-z][a-z0-9_-]{0,31}$`; at most 8 roles.
- `header`: letters, digits and `-`, at most 64. `scheme`: one word of letters, at most 16.
- `env`: `^[A-Za-z_][A-Za-z0-9_]{0,127}$`. Any other key (a `value:`) is refused.
- The cell reads the block and ignores it (`Roles` in `apps/runtime-cell/internal/recipe/recipe.go`,
  like `suite`); only the worker resolves roles. The refusals above live in the TS parser; the shared
  fixture `fixtures/recipes/kody-roles.yaml` holds both sides to accepting a valid block.

## What the planner is told

The run-plan request carries `roles` (`RunPlanRequestSchema`): name, header, scheme and the variable
NAME, never a value. The planner sets a probe's (and a given request's) `role` to the name. In a
command it explores with, it writes the header value as the shell variable
(`-H "X-Admin-Token: $ADMIN_TOKEN"`) so the machine's shell fills it. The plan check
(`checkPlanSubmission`, `PlanScope.roles`) refuses a probe or given request whose `role` the recipe does not declare.

## How the worker resolves it

`apps/runtime/src/worker/run/probe-roles.ts`. For a probe or given request with `role`, on the claim
it is about to be sent to (each side has its own machine, so its own value):

1. `exec(claim, { command: 'printenv <env>', service: <service>, stepId, timeoutMs: 10 s })`. The
   step id is derived from the round's, so a resumed workflow reuses it. The value is cached per claim for the Run.
2. The stdout, minus its final newline, is the value.
3. A copy of the probe is sent with `role` removed and the header set to `<scheme> <value>` or `<value>`
   (an existing header of the same name is replaced). The cell never receives `role`.

If the variable is unset or empty, the exec fails, the connection is lost, or the output holds
`[redacted:` (the cell masked it), nothing is sent. The round ends as a failed given request does: the
gate reads `fields.given`, with a reason such as
`role "admin" (X-Admin-Token from ADMIN_TOKEN of app) is empty in that service`. The reason names the
role, header, variable and service, never the value. A role the recipe does not declare fails the same way.
When that happens on main, the probe was never sent anywhere: its entry point is uncovered as `inconclusive` with
`inconclusiveCause` `probe_not_sent` and the reason in `probeNotSent` (`report.ts`: `probeNotSentOf`, at most 300
characters, redacted). The PR comment says ``Kody did not send the probe for `GET /x`: it could not prepare it (`<reason>`).
Fix what it names in the environment's recipe or variables, then run again.``, the check summary counts it as
`N probe(s) not sent`, and the Run page and its diagnosis (cause `probe_not_sent`) show the same reason.

The reconnaissance pass on base and the replay rounds (planned, kept-check and intent probes) resolve
roles the same way.

## Secrecy

The value is never persisted, logged, put in a report, sent to the model, or kept in evidence.

- The Run keeps the values in memory (`RunRoles`), apart from the canaries: a canary showing up halts
  the Run, a role value in an answer is only masked.
- Every string of a probe outcome (raw, base64 with and without padding, base64url) is masked as
  `[redacted:role]` the moment it comes back, before the security check, the canary check, the gate step
  or the evidence write read it. The same applies to the reconnaissance answers, the given requests'
  answers, the warm-up, the text artifacts the cell uploads for a round, and the output of the
  planner's exploration commands (the worker reads every role on the base claim first, so a command that
  echoes the value is masked).
- The recorded probe is the planned one (with `role`); the copy with the header is only what is sent.

## Limits

- At most 8 roles; one header per role; the value is one line of at least 8 characters (a shorter one would be masked inside ordinary text and field names of the answer).
- Only the environment of a compose service is read (`printenv`). A credential that is a file, a
  seeded user's login or a token the app mints is not a role.
- A value the app transforms before it echoes it (a hash, a different encoding) is not masked.
- The hub that carries the probe to the cell sees the header, as it sees any probe header.

## Not on a fork's or a bot's PR

A Run whose PR comes from a fork, or whose author is a bot (Dependabot, Renovate, an App; `authorIsBot`),
lends no role: `startRun` drops them, the planner is told of none, and every probe goes anonymous. Such a
diff steers the planner, and what a probe answers reaches the Run's report, which the PR's author reads, so
a role would hand them the base side's admin answers. A maintainer's approval to run a fork does not change
this. The worker logs `run.roles.withheld` with `reason` `fork` or `bot_author` when the recipe declared roles.
The PR side of such a Run already gets no org secret (`forkPullRequest`), so its own variables would not hold them anyway.

The planner of such a Run also runs nothing on the base machine, which holds the org's secrets and approved egress:
it is offered no `exec_on_base` and no browser exploration (`execLeft` 0), and the worker refuses a command or a
browser request it asks for anyway (`AgentInput.unreviewed`, `runtime-agent.ts`). Nothing it writes to the report
(its intent, probe ids, claims) can carry what a command on base read.

## Login roles (learned login)

An Email & Password test account of the environment is also a probe role, of kind `session`: the planner is told only its name (no header, no variable) and sets `role` on an http probe. The worker holds no value: the cell signs in with a learned script and applies the session (`Cookie`, `Authorization`) to that role's requests. A role whose sign-in fails on either side is withheld on both and its routes are `inconclusive` (`probe_not_sent`, with the closed failure code). Recipe `login:` and YAML `roles:` are unchanged. See `environment-login.md`.
