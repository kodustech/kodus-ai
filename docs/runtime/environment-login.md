# Environment login (test user for probes)

> Status (checked against code 2026-12-20): partial. "Learned login" below is implemented and unit-tested, not run live.
> What is proven: the privacy mask in a real Chromium (CI step "Browser runner privacy mask tests"), the cell's masking of
> a login account through `Handle` (explorations and commands that run before the first `session.open`, whole-token
> local part, the 8-account job), and the login script store against a real Postgres (opt-in
> `RUNTIME_IT_DATABASE_URL`). Not proven: a Run through the product with a login account (`verify-runtime`).
> The recipe `login:` form (sections "Declared in the recipe" to "Limits") is implemented and unit-tested, not run live,
> and still reads its values in the worker.

Most apps put their screens and routes behind a login. Without a sign-in, both sides land on the login page or answer
401/403 and prove nothing. A signed-in probe compares base and PR from the same signed-in state.

## Learned login

The maintainer adds a test account on the environment (**Test Accounts & Auth**, method Email & Password): role, email,
password. Nothing else. Kody learns how to sign in, the cell signs in, and probes of that role run signed in.

### Rules

- The password never leaves the cell. It is not in the worker, the hub frames, the model's prompt, logs, evidence, the
  report or the PR comment. The email is treated the same way.
- The model never sees a credential. It writes a placeholder, `{{kody:<role>.email}}` or `{{kody:<role>.password}}`, and
  the cell swaps it for the value inside the machine, at the moment the browser types it.
- A placeholder is accepted only as the whole value of a `fill` step, on the app's own origin. `.password` only fills an
  `input[type=password]` (the runner checks the element before typing). Anywhere else (a URL, a click, text, a header,
  another field) the step is refused with a closed code.
- An account configured on the environment wins over a recipe role of the same name (`roles:` in the recipe): the Run signs in with the account's session and the recipe role is left out (log `run.roles.login_wins`).
- Kody learns only on the base side of a Run, never on the PR side: the PR's code could show a fake login page. The PR side
  only replays the saved script. A Run of a fork or bot PR gets no account (as roles today).

### Flow

```mermaid
sequenceDiagram
  participant W as Worker (learner + Run)
  participant M as Model (via the product gateway)
  participant C as Cell
  participant O as OpenBao
  W->>M: "sign in as admin" (names the role and the placeholders only)
  M->>W: explore: goto /login (signed out, no placeholders)
  W->>C: browser.explore (signed out)
  C->>W: page snapshot (the cell masks what it knows)
  M->>W: save_login(steps with placeholders, signed-in selector)
  W->>C: session.open(admin, script) on base
  C->>O: read the admin password (claim token)
  C->>C: swap placeholders, type, mask the values
  C->>W: ok (never the session)
  W->>W: store the script (placeholders only)
  Note over W,C: every later Run: session.open on base and on PR, no model
```

1. **Delivery.** The product seals two pointers for consumer `login`: the password (destination: the role) and the
   account's email entry (destination `<role>.email`), next to `suite`, only for a trusted Run
   (`environment-binding-inputs.service.ts`). The email itself is in no Run request. The worker turns the pointers into a
   claim binding `{ consumer: 'login', name: <role>, ref, version, emailRef }` for the runtime claims of both sides
   (`hub-environment-runtime.ts` `bindingsOf`). The hub allows `login` bindings on runtime claims (`claim.service.ts`), and the cell accepts them on a runtime claim of the base or PR side only, never on a suite, preview or setup claim (`agent/acquire.go`). The hub has no bot flag on a claim (`forkPullRequest` is set on the PR side for a fork or a bot); a bot's base claim gets no binding because the product pins logins for a trusted Run only.
2. **Learning.** When the plan's probes or given requests use an Email & Password account's role and no script is stored
   for the current recipe digest, the worker runs the login learner on the base claim after planning and before the
   replay (a live planner's rehearsal does it earlier, when a submission first uses the account: from then on the planner has no
   command and no browser on base, and one under way ends first; a process an earlier command left behind is not stopped, and a
   planning made again on that machine starts without them, and may still plan browser probes and repository tests), with its own budget (it does not use the planner's two exploration rounds). A role no planned probe uses is
   not learned, and a fork's or a bot's Run learns nothing (`learnUsedLogins` in `run-orchestrator.ts`). The learner is
   a model loop through the product's model-turn gateway (its own toolset, `runtime-login-v1`: the gateway refuses a
   planner tool in it and these tools anywhere else) with two tools:
   `explore` (a browser exploration that runs signed out and only looks at the page: the worker and the cell both refuse a placeholder in it, because nothing is typed while exploring) and `save_login` (the only place placeholders go: the steps and a CSS
   selector visible only when signed in). The worker checks a saved script by opening a session with it on base; only a
   script that signs in is stored, with the http service it was opened on when the model named one (`LearnedLoginSchema`: an API exposed before
   the frontend is not where the sign-in page is). The first http service is stored as no target, so the release before `target` reads
   that script too; it takes a script on another service for none, and its own failed learning (it cannot name a service) marks the row
   failed: after a rollback or a mixed deploy, the next Run of this release learns that sign-in once more. On a machine that holds any credential but a login's (an app variable, a probe
   role's header) the cell refuses every `explore`, not the sign-in (`Claim.refusesLooks`): no look is asked for, the model is told it cannot see the page and saves from guesses. A
   guess that does not sign in marks nothing on the account, which stays not learned, and the next Run tries again (`login.learn.done` with `unseen` and the code); an account an earlier Run marked failed keeps
   that note until a sign-in works; the same holds when no look showed a page. Only an unreadable credential is still noted. An element named in a script written unseen is stored with the absence of the sign-in page's password field, and of its email field when the form asks for the email on a page of its own, read from a step between the two fills that may leave the page: not a wait, Tab or a click on a field (`signedInWithoutForm`), for the sign-in page may show it too; without a named element nothing is stored there. So an app that keeps such a field in its signed-in pages, hidden included, is not learned unseen, nor is one whose only mark is on `<html>`. Both tools declare their closed steps, and a call refused for its shape says what is wrong and costs no round (`LOGIN_LEARNER_LIMITS.shapeRefusals`). Before the model starts, Kody opens the sign-in path on each http service (`openedFirst`) and every answer names the service it came from. A script with no `signedIn` counts as signed in when every field it filled is gone (`formGoneSelector`) and the sign-in page, opened again with the session, shows none of the form's fields, nor what the script clicked to open it (a dialog, a choice of how to sign in; nothing is clicked with the session, and a form opened by a key needs a named element; the look finds, clicks and fills an element as the sign-in does, open shadow roots included, on a cell of this release) (a machine that refuses looks cannot tell, and asks for a named element). A canary in what the model would read, the Run's stop or its deadline ends the
   learning: the tool answers a fixed text (never the error), nothing more is stored, and `login.learn.aborted` is logged.
   A model that saves nothing leaves the account as it was: no sign-in was tried, so nothing is marked failed.
3. **Session.** A new step, `session.open { role, script }`, on a runtime claim. The cell resolves the binding, registers
   the values in the claim's redactor before anything runs, swaps the placeholders, runs the runner in `login` mode on a
   throwaway context, and keeps the resulting session (cookies, local storage, IndexedDB when it fits the cell's 1 MiB
   bound, and the last usable `Authorization` header the app's own frontend sent after the last fill by the time the
   signed-in selector shows: a guest token sent at submit gives way to the session's, never `Basic` client credentials
   nor an empty or `null` token) in the claim's memory until release. That context follows a top-level redirect to the
   app's own origin (a POST-redirect-GET sign-in) as a new navigation the guard routes again, its cookies kept; a
   subresource answered with a redirect (an avatar behind a blob redirect) is aborted, never followed, and the sign-in
   goes on; any other redirect (a top-level one to another host or port, a loopback name, or a streamed request) stops
   the sign-in at its step with that step's code, and a probe's context still refuses every redirect. Every page, here and in a
   probe, is opened at `http://app.localhost:<port>`: Chromium gives plain http a secure context there only, so
   `crypto.randomUUID` and Secure cookies work as they do for the app's developers (`browser-runner/app-host.mjs`). Once the
   state is read, what a signed-in app keeps asking for (polling, a listener) is aborted without failing the sign-in. The signed-in element is waited for up to 30 s (`SIGNED_IN_TIMEOUT_MS`): the sign-in is
   the first use of an app just reset. A probe that signs in inside its own round gets the longest session, 60 s, and up to 30 s more for the sign-in (`Session`, `SignInGrace`,
   `internal/browser/browser.go`). The reply is `ok` or a closed
   failure code with the step index. The session's token-like values join the redactor too (cookies, token keys and
   JWTs in local storage and IndexedDB, never a stored profile). A browser probe of the role is refused when a browser
   restored from the session would be signed out: no browser state at all, or, for a session that sent an
   `Authorization` header, a state that holds neither that token, nor a stored token, nor a session cookie (httpOnly or
   named as one, never a CSRF cookie); a language preference or an offline cache alone is not a session.
4. **Use.** A probe with `role` uses the session of that role on that claim:
   - Browser probe and exploration: the recorded context starts from the session's storage state. A browser probe sets `role` like an HTTP probe; the worker opens the session before it is sent, and a role with no open session is refused by the cell (`probe_refused`).
   - HTTP probe: the cell sets `Cookie` (cookies whose domain matches the app) and the captured `Authorization`, only for
     the app target. `Set-Cookie` values in the answer are blanked, since a rotated session is a value the redactor has
     never seen.
5. **Failure.** A role whose session fails to open on either side is withheld on both sides: one side signed in and the
   other not would read as a regression. Before the replay, the precheck opens the role on both claims (and lifts a
   withhold the planner's recon recorded before the script was learned); after a `machine.reset` each round reopens the
   session on its own claim only, and the side that cannot sends nothing. Every sign-in is its own step (a resumed Run
   signs in again). A claim that cannot get an account (the cell names no
   `environmentBindings` or no `loginSessions`, or the hub mints no token) goes without it: the role is withheld on both sides,
   the planner is not told of it, the Run goes on and its diagnosis carries the note `accounts_not_delivered`. An app's own
   secret in the same place blocks the claim (`environment_binding_unavailable`). Its probes are not sent; their entry points are inconclusive with cause
   `probe_not_sent`, and the text carries the closed code and the step (`the login of role "x" failed (not_signed_in at step 3): ...`, the step counted from 1 as on the account screen; the cell numbers steps from 0). There is no separate `login_failed` cause. A replay that fails on base marks the script stale and the next Run learns again, but only when the failure is the sign-in's own (`login_page`, `field_missing`, `not_a_password_field`, `step_failed`, `not_signed_in`). A `timeout`, `unavailable` or `runner_failed` leaves the script alone, and `credential_unavailable` is noted for the screen without touching it.

### An app that lets people sign up

With no test account the planner makes one through the app's own routes. The requests that got in on base are kept per
environment (`runtime_known_access`, migration 90; `libs/runtime/planner/known-access.ts`) and shown to the next planner as
data. Only their structure is kept: method, path, field names, captures, `{{name}}` slots, the content headers and the
headers that carry a slot. Every other value is a marker of its kind (`<email_1>`, `<password_1>`), the same marker for
the same value, and the next planner writes values of its own there. Names and paths are bounded and of a closed shape;
a sign-in with one that is not is not kept, nor one with a credential in it or with a role of the environment. A stored
row is read under the same rules, so an older one gives its structure or nothing. Not proven live yet.
A path keeps only common route words and words of the repository's own file names (`routeWordsOf`); any other part of it is a
marker, and with no file list only the common words stay.

### Stored

| What | Where |
| --- | --- |
| Email | product Postgres, `runtime_environment_auth_accounts` (the screen shows it to org members), and a second OpenBao entry the API writes with the account under a random id kept in the row (`email_secret_ref`; an edit that changes the email makes a new entry and retires the old one, an edit that keeps the email keeps its entry, a change that fails removes what it wrote). An account saved before that column has no entry: the cell answers `credential_unavailable`, the script stays in use, and the screen asks to save the account again. The cell reads it with the claim's token (the hub grants `emailRef-v1` beside the password); the Run path never carries it |
| Password | OpenBao, written by the API, read only by the cell with the claim's token (as today) |
| Login script (steps with placeholders, signed-in selector, recipe digest, verified time, last failure code) | Runtime Postgres, new table `runtime_login_scripts` (migration 88), written by the worker (a learning never overwrites a script verified after it began, and a failure of an attempt that began before a newer script was verified, or before a session of the same recipe digest opened on base with the stored one (`noteOpened`: a planner's rehearsal, the precheck or a replay), leaves the row as it is; when a failure is already noted on the row, or a third Run notes one in between, or the older one is written first, the next Run learns again; "began" is read from the database's clock, `databaseTime()`, the clock `verified_at` is written with, never the worker's); the product reads it to show the account's status |
| Session | the cell's memory, per claim and role, gone at release |

The security hardening branch also needs a migration number above 87; whichever lands second renumbers.

### Product

The account row shows the login state: learned (with the date), not learned yet, or failed (with the step, counted
from 1). A state recorded before the account's last save, or for an earlier account with the same role, reads as not
learned yet; a failure under the environment's current recipe shows as failed even while the script of an earlier
recipe is kept. The `login_command` method leaves the form and the paste parser: nothing runs it. An existing
`login_command` row can only be deleted (the form offers no edit, and the paste editor refuses it).

### Proof required

- A marked password and email are absent from worker logs, hub frames, model requests, evidence, the report and the
  comment, through a full learn and replay.
- Placeholders in a URL, a click, text, a header, or `.password` into a non-password field are refused.
- A fork or bot PR's Run gets no `login` binding.
- A session that opens on base and fails on PR withholds the role on both sides.
- On the dev stack: a Proof on a route behind a login that today ends "not tested" is tested on both sides.

The recipe `login:` and `roles:` below read the values in the worker with `printenv`. Moving them into the cell, with the
same session step, follows the test-account path.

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
The environment's Email & Password accounts reach it as roles of kind `session`: it names one in a browser probe's `role` for a
screen behind the login. The plan check refuses a browser probe whose `role` is not one of them (`PlanScope.sessionRoles`).
With neither, it puts a screen only signed-in users see in cannotProve with the reason "the environment declares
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
| Screenshots, video | A password field renders as dots. The email is covered in the page before it paints: the runner injects `privacy-mask.mjs` into every frame of the recorded context (`addInitScript`), on base and PR alike. The rules, by what the value is: |

**Mask rules.** `job.privacyMask` holds, for each account the claim opened, its email as saved and its local part (the part before `@`, from 3 characters), each once; the runner reads them in any letter case and the list is capped at 32 values. An environment holds at most 8 accounts (`MAX_ENVIRONMENT_ACCOUNTS`; saving a ninth is refused), so a claim carries at most 8 login bindings: the schema in `libs/runtime/protocol/messages.ts` and the cell's `claim.acquire` check (`protocol.MaxLoginBindings`) refuse a claim with more, and 8 accounts x 2 values plus the recipe login's email stay under 32. A longer list still fails the round closed in `checkJob` and `runner-job`, it is never cut. Every opened account is in every round, whatever the round's role: a page may show any account's email. The list is never logged.

- The mask hides what paints, never what the page holds. Text stays as the server and the app wrote it and each value in it is covered by a CSS highlight (`CSS.highlights`) that paints a solid grey box with no glyph, so a step reads the real text (`expectText`, `getAttribute`), a server-rendered page hydrates with no mismatch, and the round's result masks what the step read (`maskerOf`, then the cell). Attributes the app reads (`data-*`, framework state such as `data-page` or `wire:snapshot`, `href`, `title`, `aria-*`) keep their value; only `placeholder` and `alt`, which the browser paints, are rewritten to `••••••`. Generated content (`content: attr(data-who)`) of an element whose attribute holds an email is covered by a style rule on that attribute. A same-origin frame (about:blank, srcdoc, script-written) is covered the same way from its parent, also after `document.open`.
- A value with an `@` (the email, also in its URL-encoded forms) is covered wherever it shows in text: in open shadow roots and in closed ones made by `attachShadow` or by declarative shadow DOM.
- A value with no `@` (the local part, which an app greets a user with) is covered only as a whole token: not inside a longer word ("Administrator"), not next to `/` or `_` ("/admin/users", `admin_panel`). The percent-encoded and form-decoded spellings of a local part with `+` or `%` are covered where the plain one is.
- A `<select>` with an option that holds a masked value paints no text (style); its options keep their labels, so a step picks one by label. SVG `<text>`, which a highlight does not cover, and a browser without the Highlight API fall back to replacing the text with `••••••`.
- An input or textarea whose value holds a masked value (an email, or a local part that is the whole value) keeps its real value and is hidden by style (the dots of a password field), so a form that submits it still works. The style is re-applied if the page resets it (`removeAttribute`, `setAttribute`, `cssText`), so the field shows the same pixels as the masked one.
- Values set by property are caught by the setters and a per-frame check; a `MutationObserver` runs before paint. The exploration pass reads the page back through the CLI, so it masks that text (snapshot, page content, candidate names) with `maskerOf` before it leaves the runner, and drops a candidate whose selector holds an email.
- The cell's redactor holds the same values and masks every text that leaves the cell (command output, exploration snapshots, results, logs): the email in any letter case and its URL-encoded forms, and the local part as a whole token in any letter case (`Known.Token`), both as `[redacted:login]`. A local part with URL-reserved characters (`qa+kody`) is masked in the spellings a URL or a form body carries it as well (`qa%2Bkody`, `qa%2bkody`, and `qa kody` once a form is decoded), still as a whole token (`redact.TokenForms`; `tokenForms` in the runner). It reads the emails of every login binding at the start of each step (`registerLoginIdentities`), so an exploration or a command of the planner or the learner that comes before the first `session.open` is already masked.
- The list covers browser probes and explorations alike. See "Residual risk" below.

### Residual risk

- Masking is a test a page can run. The mask covers only what is on its list; a page that holds a guess at an account's email (typed into its own script) can look for the mask's highlight or style over its own text and learn whether that account is one of the claim's. The list cannot be narrowed to fix this: leaving an opened account out of a round would leave its email readable in that round's recording, and hiding it is the stronger property. The value of learning "this email is an account of the environment" is low for a test account that is not a real person's, and the guess must be right.
- A local part that is also an ordinary word ("admin", "test") is covered only as a whole token, so a page that paints it inside a longer word shows it.
- A local part shorter than 3 characters is not masked on its own (it would blank ordinary words); its full email is.

The mask works on the DOM. What it cannot see can still show the email in a recording:

- Pixels the page draws itself: a `<canvas>`, an SVG `<text>` rendered from a font path, a WebGL view, a `<video>`.
- Images and PDFs served by the app that print the email (an avatar with initials, a PDF viewer, a QR code).
- Text the app builds from pieces the mask never sees whole (split across nodes, or letter by letter).
- Text painted from an attribute other than by generated content: a `title` tooltip (outside the page, not in a recording), and generated content whose attribute holds only the local part.
- `placeholder` and `alt` are rewritten in the DOM before the page's code runs, so a framework in development mode can log an attribute mismatch while it hydrates; it does so on base and PR alike, so the round's console comparison sees it on both.
- The page's text itself: the highlight changes pixels, not the DOM, so a script of the page (or a trace snapshot) reads the real value. A round with a login or a mask records no trace for that reason, and every value a step reads is masked in the result.
- Frames: the init script runs in every frame the browser reports, including cross-origin ones, but a page the app opens in a new window or a native browser dialog is outside it.
- Server-rendered images, such as a screenshot the app takes of itself and shows back.
- A screenshot's grey `mask` boxes are not used: the highlight covers only the value's own glyphs and leaves the layout the same on base and PR, where a box over the element that held the text would hide its siblings too.

A team that cannot accept this uses an environment test account whose email is not a real person's.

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
- The exploration pass (`browser-runner/explore-job.mjs`) signs in only through a role's open session; it applies the same privacy mask.
- A login failure ends the round as a runner failure; reporting it as missing authenticated coverage in the comment (as
  `not_authenticated` does for http probes) is not wired.


### Rotated session values

A token the app rotates during a signed-in round (a `Set-Cookie`, a header such as `X-Auth-Token`, a token field of a response body, the storage the context ends with) joins the claim's redactor before the round's text, network list or HAR leaves the cell, for browser rounds (`capture.Rotated`; the runner reports `sessionEnd`) as for HTTP probes. An exploration with a role does not do this yet.

For an HTTP probe, signed in means any of: a role of kind `session`, a role whose header the cell fills (a `probe` binding), or a value the cell holds from an earlier step (`probe.run` `hold.fill`), an account the plan made itself included. `Set-Cookie` values are blanked for all of them (`mayRotate`).

A held value taken from a step that carried a credential of the environment, by its role or by another such value, counts as that credential (`claims.HeldValue.Derived`): a probe filled with it asks for no database effects and keeps no evidence, as a probe with the role does (`probeCarriesCredential`). An account the plan made through the app's sign-up keeps them. A masked value under 8 characters, or with less than that after its scheme, is not held (`probe.hold.refused`): the cell could not mask it everywhere.

### Browser probes on a login claim

A claim with login bindings plays browser probes (the runner gets the session and the mask, never a binding) and keeps their uploaded evidence, also when the claim holds `probe` bindings beside the logins: the runner holds no binding and the claim's redactor holds every binding value. A `probe` binding is only applied by the cell to the headers of an HTTP probe it sends itself (`bindProbe`); the egress injector swaps the claim's org secrets, never environment bindings, so the browser's traffic carries no probe binding's header or value (`TestBrowserProbeGetsNoProbeBinding` pins it). One with an `app` binding refuses them (`credential_scope`): the app's own credential could show in a page. Explorations stay refused on any claim that holds a binding other than a login.

### Learner budget

Per role per Run, on the base claim only: at most 4 `explore` rounds and 2 `save_login` attempts, one model loop through the product model-turn gateway (task `runtime.plan`, `workerLoginLoop`), at most 1 500 output tokens per turn. It starts from the account's login path (`configuredLogins[role].loginPath`). Learning runs only for a role the plan uses, only when no script is stored for the recipe digest, and never for a fork's or bot's Run. A failed learning marks the role failed, unless the model saw no page, and the Run goes on: the role is withheld on both sides.
