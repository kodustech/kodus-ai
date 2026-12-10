# Environment login (test user for the browser probe)

> Status (checked against code 2026-12-06): implemented in code and unit-tested, not run live. This is Phase 2 of
> [environment-auth-and-config.md](environment-auth-and-config.md) for the `email_password` method, in its first form:
> declared in `.kodus/workspace.yaml`. There is no product screen for it yet.

Most apps put their screens behind a login, and the browser probe opens the PR's changed screen on the base and on the PR.
Without a sign-in both sides land on the login page and prove nothing. The environment declares its test user's login once;
the probe signs in on each side before its steps, so base and PR are compared from the same signed-in state.

## Declared in the recipe

`.kodus/workspace.yaml`, top-level `login:` (the TS definition is `RecipeLoginSchema` in `libs/runtime/protocol/recipe.ts`;
`recipe.schema.json` is generated from it; the shared fixture `fixtures/recipes/kody-login.yaml` holds the cell to accepting it):

```yaml
login:
  path: /login                              # the login page on the app
  email:                                    # a service variable ...
    service: app
    env: E2E_EMAIL
  # email: { value: qa@example.test }       # ... or a literal, only for a clearly test-only account
  password:                                 # always a service variable, never a literal
    service: app
    env: E2E_PASSWORD
  email_selector: "input[name=email]"
  password_selector: "input[type=password]"
  submit_selector: "button[type=submit]"
  signed_in_selector: "[data-testid=user-menu]"   # visible only once signed in; the login failed when it never shows
```

- `service` and `env` work as in [probe roles](probe-roles.md): the compose service whose environment holds the value, and the
  variable's name. A typical case is an app whose dev or e2e boot uses an auth emulator and a seeded test user: the seed's
  email and password are already variables of the app's environment.
- `path`: one leading `/`, never `//` or a backslash, nothing that reads the code (`.git`, `.env*`, `.kodus`, `proc`, `sys`).
- Selectors may not use Playwright's `internal:` engines. A key other than these (a `password: { value: ... }`) is refused.
- The cell reads the block and ignores it (`Login` in `apps/runtime-cell/internal/recipe/recipe.go`); the worker resolves it.

## How a probe signs in

1. The worker (`apps/runtime/src/worker/run/probe-roles.ts`, `RunRoles.prepareBrowser`) reads the two variables with `printenv` on
   the claim the browser probe goes to (each side has its own machine), the same way as a role, and puts them in a copy of the
   probe as `spec.login` with the selectors. The recorded probe is the planned one, without `login`. A value that is unset,
   empty, over one line, shorter than 8 characters or masked by the cell is a failure that names the field and the variable,
   never the value: the probe is not sent and the round ends as a failed given request does. Its entry point is then
   uncovered with `inconclusiveCause` `probe_not_sent` and that text in `probeNotSent`, which the PR comment, the check
   summary and the Run page show (see probe-roles.md).
2. The cell (`internal/browser`) checks `login` against the same closed rules as the steps, then puts it in the runner's job.
3. The runner (`browser-runner/login.mjs`, called from `run-job.mjs`) signs in on a **throwaway context nothing records**: it
   goes to `path` under the same network guard, fills the two fields, clicks submit and waits for `signed_in_selector`. Its
   storage state starts the recorded context, so the typed values are in no video, trace or HAR. A failed step is a `LoginError`
   named by a code (`login_page`, `email_field`, `password_field`, `submit`, `not_signed_in`), never by the page's own message.
   The round then ends as a runner failure (`failure: runner failed: login failed: <code>`), no step plays on a page that is not
   signed in, and the cell marks it `RunnerFailed` like any partial round.
4. The recorded context plays the probe's steps as usual. A round with a login records no trace (it would hold the session
   cookie in a zip). Its HAR is rewritten before it leaves the runner: `Cookie`, `Set-Cookie` and `Authorization` values and
   every cookie list are blanked and both values are masked; a HAR the runner cannot read is dropped.

The planner is told a login exists, by `browserLogin` on the run-plan request (`path` and `signedInSelector` only, from
`RunRoles.loginForPlanner`): on a UI change it plans a screen behind the login as signed in, starting at that screen's route.
Without a declared login, it puts a screen only signed-in users see in cannotProve with the reason "the environment declares
no test login (login: in .kodus/workspace.yaml)", so the developer is told what to add.

The planner never sees the values and never writes the login: a browser probe it writes with a `login` is refused by the plan
check (`checkPlanSubmission`) and by `prepareRole`, and neither message repeats it.

## Where the credential can be seen, and how it is masked

| Place | What happens |
| --- | --- |
| Recipe, planner prompt, report, logs | Only names (`service`, `env`) are there, never a value. A literal email is the one value in the recipe, and only a test account belongs there. |
| Worker memory | `RunRoles` keeps the values to mask; they are never persisted. `redact` masks every string of a probe outcome (raw, base64 with and without padding, base64url) as `[redacted:role]`, and `refusal` blocks model text that holds one. `prime` reads them on the base claim first so an exploration command that echoes one is masked. |
| Hub | Sees `spec.login` in the probe frame, as it sees a role's header (see probe-roles.md "Limits"). |
| Runner result (console, step values, network URLs) | Masked by `maskerOf(login)` (raw, URL-encoded, base64 forms) as `[redacted:login]`. |
| Cell | `Capture.Run` adds both values to the round's redactor (`withLogin`), so the console, step values, network URLs, HAR and trace are read through it as well as through the claim's redactor. |
| Screenshots, video | A password field renders as dots. A screen that prints the email shows it: the login only ever uses a test account. |

## Secret delivery today

Environment secrets delivered through OpenBao are host-bound HTTPS-header placeholders swapped by the cell's injector
([sandbox.md](sandbox.md)); a form-field fill cannot use them, and delivery of secrets to cells is switched off in the dev
stack. So the credential comes from the service's own environment (the test user the seed creates), exactly like a role. A
write-only secret reference that the cell resolves at use time (the `email_password` row of
[environment-auth-and-config.md](environment-auth-and-config.md)) is the follow-up; it replaces step 1 and nothing else.

## Not on a fork's or a bot's PR

Like roles, the login is withheld from a Run whose PR comes from a fork or whose author is a bot (`startRun`, log
`run.roles.withheld`): such a diff steers the planner and what a probe shows reaches the report its author reads.

## Limits

- One login per environment, one form (email, password, one submit). SSO, magic links, MFA and OAuth are not covered
  (`login_command` and `storageState` in the proposal).
- The session lives in one round: each browser round signs in again. Nothing is shared between sides or Runs.
- The exploration pass (`browser-runner/explore-job.mjs`) does not sign in yet.
- A login failure ends the round as a runner failure; reporting it as missing authenticated coverage in the comment (as
  `not_authenticated` does for http probes) is not wired.
