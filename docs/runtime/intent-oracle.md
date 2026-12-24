# Intent oracle

> Status (checked against code 2026-11-28): implemented. Intent author, closed assertion set, `decideStatedIntent`, described-change rules and the PR section are built (apps/runtime/src/worker/intent, libs/runtime/gate); the org setting field and its storage are not (only the Run request `intentChecks`).

The gate compares the PR with its base. That finds regressions, but it cannot tell whether a change does what the PR says it does: a route the PR adds has no base to compare with, and a behaviour the PR changes on purpose differs from the base whether it is right or wrong.

Measured on kr-shop, 2026-11-18, four features, each as a PR with a planted bug and as a correct PR with the same description:

| Feature | Bug PR | Correct PR |
|---|---|---|
| Quote with a coupon (#7/#8) | no regressions | no regressions |
| Filter by item (#9/#10) | regression, on the wrong request (the planner copied the bug's parameter name from the diff) | regression |
| Order total (#11/#12) | regression | regression |
| At most 10 units (#13/#14) | regression | regression |

In every pair the bug and the correct PR got the same verdict: the bug is caught for the right reason in 1 of 4, and 3 of 4 correct PRs fail the check.

The intent oracle checks what the PR says it does.

## Decisions

1. **Scope**: new routes and behaviour a PR changes on existing routes.
2. **Sources**: the PR description and the linked tasks (GitHub issue, Jira, Linear, Notion, Azure), as untrusted data. Never a code comment, never a README.
3. **The expected value never comes from the PR's code.** The intent author does not read the diff's content or the head's files. It reads the PR text, the linked tasks, the entry points (method and path) and what the base answers. A planner that reads the code copies the bug (kr-shop #9).
4. **No LLM in the verdict.** The intent author writes executable assertions before the Run tests; a deterministic check decides.
5. **Every assertion quotes its source.** It carries the exact sentence of the PR or task it comes from. An assertion whose quote is not a substring of the source text is dropped before the Run tests.
6. **No stated intent, no assertion.** A PR that describes no testable behaviour gets none, and the comment says so.
7. **A failed assertion is an intent mismatch**: a finding of its own kind that does not fail the check until its false-positive rate is measured.
8. **A passed assertion may explain a difference.** A base-against-PR difference is a described change, not a regression, only when all hold:
   - an assertion from a quoted sentence covers the probe;
   - that assertion passed on the PR side, on every round;
   - every differing field is one the assertion reads;
   - the PR did not answer 5xx.

   Anything else stays a regression. A described change is shown on the comment and never fails the check.
9. **On by default** for an org the Runtime is released to, with an org setting to turn it off.
10. **When the review replaced the description, the author's words still count.** A code review set to replace the PR's
    description leaves only Kody's summary in the body, and that summary is not a source while the author's text, or a task, is there (it is written from the diff and
    states a bug as intended). The PR trigger reads the PR on every event of a repository in an environment, whatever the
    mode, and keeps the last description its author wrote (`runtime_pr_author_descriptions`, one row per org, repository
    and PR; a body that is only Kody's summary never replaces it). A Run whose body has no author text left carries the
    kept one (`libs/runtime/api/application/pr-author-description.service.ts`). A PR the Runtime first read after the
    review replaced its body has none kept and goes as before: with no author text and no linked task, the author
    reads the summary's text as the only source, marked `kody-summary` (`statedIntentSources`), so the Run is not left
    with no intent. Because it is written from the diff, a sentence of it can flag an `intent_mismatch` but never
    explains a difference: `decideStatedIntent` leaves a `kody-summary` check out of every "described change" rule, so
    a bug the summary spells out stays a finding. The author is told to assert only the behavior of a request it
    states, and the comment words the source as "Kody's summary of this pull request".

## Assertions

Closed set, evaluated on the PR side's JSON response (`fields.json`), never code:

- `status`: the HTTP status equals a number.
- `equals`: a JSON path equals a literal (`$.total == 320`).
- `sameAs`: a JSON path equals another (`$.charge == $.total`).
- `computed`: a JSON path equals arithmetic over other paths and the request's own fields: `+ - * /`, numbers, parentheses, and a tolerance for money (`$.total == $.unitPrice * $.quantity`, ±0.01).

Paths are `$`, then `.key` or `[index]`; `$request.key` reads the request's JSON body inside `computed`; an `equals` literal is any JSON value (`$ == [{"id":1,…}]` for a whole list). An intent probe's own expectation is its assertions, so an answer the PR did not change is `not_reproduced` when they hold and `pre_existing` when they fail.

## Choices the build made

- **Which difference an assertion reads**: the fields under its paths; a `status` assertion that held where the status changed to a refusal (4xx) also reads the body (a refusal's body says nothing next to main's, kr-shop #14); any other held status reads the status only; a path through an array index reads one element, never the whole array.
- **A success stated only by its status** (owner decision, 2026-12-18): where the status changed to a 2xx the PR's own text asserts (every PR round 2xx, no 5xx), the body changed with it, and no assertion of the text reads any body path, the probe is `inconclusive` (`unprovenSuccess`): never a finding, never a described change, and the Run is partly tested. A correct PR (kr-shop #18: main 400, the PR 201 with the new order under a bare `status: 201`) and a regression (main `400 {error}`, the PR `200 {total: 52}` under a bare `status: 200`) answer this same shape, so no rule tells them apart. Its reason (`STATUS_ONLY_SUCCESS_REASON`, shown under the path on the Run page) says the body was not proven and that an assertion on the response body would prove it; the comment lists the entry point as not tested with the generic inconclusive line (no new `inconclusiveCause`, so no schema change and no deploy order). This applies to a planned probe lent only that status too, and an intent probe of this kind holds its entry point back (Coverage below). Where main answered no 2xx and held assertions read only part of the new body (#18 with `status: 201` and `$.quantity == 1`: `json.id`, `json.item` and main's `json.error` unread), the probe is `inconclusive` too, with `PARTIAL_BODY_SUCCESS_REASON` ("only part of the new response body was checked"); before this branch it was a `described_change` (the held status carried the whole body). A body assertion that fails still makes the mismatch or keeps the finding; main 2xx → PR 2xx with an unread body field stays the finding; an assertion on `$` reads the whole body and describes it. Kody's summary, a 3xx and a change the diff already marks intended keep the comparison as it was.
- **Planned probes**: explained only through an intent probe with the same method, path and query, target and JSON body (headers aside). That intent probe is not replayed: its assertions are read on the planned probe's own PR rounds. A failed one is recorded beside the planned verdict, which keeps its regression.
- **What a mismatch replaces**: `not_reproduced`, `pre_existing`, `new_endpoint`, `inconclusive` and a non-5xx `behavior_change`. Never a 5xx, a lost machine or an error on a new endpoint.
- **Coverage**: a described change settles its entry point; an intent mismatch settles nothing; an intent probe the gate could not decide never holds an entry point back, except one that proved a success its text states but not its body (`UNPROVEN_SUCCESS_REASONS`, `run-state.ts` `decideSealed`): that request is never green. The check title adds `· N described change(s)` and `· N not what the PR describes`.
- **The setting**: the Run request's `intentChecks` (absent: on). The product's settings field, its storage and the request builder are not built yet.
- **Inputs**: the planner's requests to the diff's routes are request templates (method, path and query, headers with no credential, body; never its `expected`, `purpose`, assertions or claims). The PR's text wins where it names a parameter or a field (kr-shop #9's planner copied `?items` from the bug). The base's answers are not passed yet. Its tokens count as `intent` in the metrics and the spend report.
- **Length**: `.length` on an array is its length (`$.length`, `$.items.length`); it counts a list, it never explains what is in it.
- **every** (two kinds added to the closed set): `$[*].item == "keyboard"`, one `[*]`, also nested (`$.items[*].sku`). An empty array fails unless the assertion sets `allowEmpty` (a filter with a seeded match is not met by an empty list). It explains an array's difference together with a length assertion on the same array, or alone when its sentence says "only" (kr-shop #10).
- **includes**: a path's string contains a literal; on `$`, any string of a JSON answer or a body that is not JSON. For a quoted message (kr-shop #13). It explains no field.
- **Rules of a route**: a `sameAs`, or a `computed` with no `$request` path, is a rule over the answer's fields. It may also explain another planned probe of the same method and route (`GET /orders/:id`, kr-shop #12), and there it never flags: a failure on a request it was not quoted for is not recorded.
- **A status that depends on the value** (v1l, #44): when the text gives one request shape several statuses (`sofa` refused with 400 `unknown item`, `keyboard` accepted with 201), a planned probe of that shape with another value is explained only by a refusal whose quoted message it also answers. A bare status lends nothing, and nothing is lent when a sentence of the route failed on its own request (a PR that refuses `keyboard` answers the refusal's message too).
- **sorted** (2026-12-22): `$[*].price` ascending or descending ("cheapest first"), over numbers or ISO dates. It cannot be evaluated on another value, an absent list or field, or fewer than two distinct values. It explains a pure reorder only when its field tells every element apart.
- **Placeholders** (2026-12-22): a request never carries a route parameter or a variable as the text writes it (`/orders/:id`, `?limit=N`). A rule over the answer's fields takes the record of the planner's request to the route; anything else is kept as a rule-only intent.
- **Names of fields** (2026-12-22): on `$`, `includes` also holds for a whole key of the answer; an `includes` of one word the source never quotes is dropped.
- **Counting is not enough** (2026-12-22): a probe that asserts only a length where its sentence says which elements or in what order plays as it is, and is asked again once in the repair turn.
- **The judge** (2026-12-22, rule only, not wired into a Run): `gate/intent-judge.ts` `outcomeWithJudge`. A check fails only when the gate and a model judge both see a problem; where they disagree the author is asked, never green. A 5xx never goes to it. Wiring it reopens decision 4.
- **What cannot be evaluated** (v1e): an expression with an absent or non-number operand, or a division by zero, is inconclusive: never a mismatch, never an explanation. On an answer the app refused (4xx), an assertion other than the status is inconclusive unless the probe asserts a 4xx itself (the refusal the text describes, #13); a 2xx the probe asserts is what fails. `$request.body.x` is refused at validation: `$request` already is the body.
- **Request values** (v1e, #28): a probe with an assertion other than a route rule only sends values its source gives. A value of a key the text names (a query parameter, a body field, a path parameter of the entry point) must be a whole token of the text; a key it does not name may also take a value of a request template (#13's `item`). Otherwise the probe is dropped with the reason.
- **Rule-only intents** (#50): a probe dropped only because its request sends a value its source never gives is kept as a rule when its sentence is the author's (a description or a task, never Kody's summary). The usual case is data that must exist first: `POST /carts/{{cart_id}}/items` for "adding more than what is left answers 409 with `available`", which an intent probe cannot make (it has no `given`). A rule is never played, so it never makes an `intent_mismatch` and never counts in the assertions line; it is never the twin of a planned probe, even of its very request. It only lends its assertions to planned probes of its method and route (`statedIntentChecksFor` `rules`), through the same rules as any intent probe: lent checks that do not hold on the planned answer are dropped, a bare status lends nothing when the text gives the request shape several statuses, never over a 5xx, and a rule over the answer never explains a status change. A whole `{{name}}` path segment is one path parameter (`intentRouteOf`): it matches `/carts/:id/items`, never a literal segment or another depth. Its described change is listed with its sentence like any other. Ids `intent-rule-<n>`, also in the dropped reasons (`run.intent.authored` logs `rules`).
- **Request shape** (v1e, #18): a held `status` also explains a planned probe of the same method, route, query keys and JSON body keys, values aside; it only explains, and over a 2xx it explains the status only, never the body (main 400 to PR 201 with new body fields stays a finding unless an assertion on that request reads them). `equals` stays with its own request.
- **Added routes** (v1e, #20): on a route the diff adds, with every base round 404/405 after a ready check, the PR's answer under 500 is `new_endpoint` even when it is a 404/405 of its own (a missing order); 5xx stays `new_endpoint_error`.
- **Output**: one turn asks for 16 000 output tokens (the product lowers it to the Run's budget) and compact JSON; an answer that is not the JSON asked for is asked again once, inside the same step, both turns counted. Probes the checks refuse for their shape (the item's schema, such as an empty `assertions`; no assertion of the closed set left; a request the observer refuses) are asked again once, with the checks' exact reasons and each one's quote and source unchanged (`intentRepairMessage`); the repaired ones that pass the same checks are kept, the rest stay dropped. A repaired probe that cites another quote or source, or asserts only a status its sentence never names, or only a success status where its sentence also names a value or a field (a weaker check than the claim: a bare `status: 200` reads no field), is refused (`withRepairedProbes` `refused`). A quote or source not found, a value the source never gives and the probe cap are guards and are never asked again, and a shape error whose quote or source fails its guard, or that has none, is never asked again either. The repair turn runs inside the same step, its tokens are counted, it is skipped when the Run is stopped or has less than the turn's timeout (`INTENT_REPAIR_TIMEOUT_MS`, 120 s) plus `INTENT_REPAIR_RESERVE_MS` (5 min, for the probes) left, it carries the Run's abort signal and a deadline at that timeout, and a failed or aborted repair turn leaves the first answer's probes as they were. Log `run.intent.repair` (`asked`, `repaired`, `rules` when a repair is kept as a rule, `dropped`, `skipped`: `stopped`, `deadline` or `failed`).
- **Steps**: `intent:author` after the plan, `phase:intent_probes` and the intent probes' rounds at the indexes after the plan's and the kept checks' (each keeps its index even when a planned twin plays it): a new `RUNTIME_RELEASE_VERSION`.

## Browser intent checks

> Status (2026-12-08): built and covered by specs (`libs/runtime/gate/browser-intent.spec.ts`, `apps/runtime/src/worker/run/run-browser-intent.spec.ts`); not yet run on the dev VM.

kr-shop #50 (dev VM): "The orders page shows each order's status." The planner's browser probe on `/` read `#orders` in an `expectText` step, the text differed, and the gate called it a regression: the description's authority only reached HTTP probes. Option A was chosen: a sentence about a page becomes closed assertions, and it explains only the steps it covers. Option B (any difference on a page the description names is intended) was rejected: it hides a real bug on the same page.

- **Input**: the author gets `pageTemplates` (`pageTemplatesOf`): the page each planned browser probe opens first (its first `goto`, query and trailing slash aside) and the selectors its `expectText` steps read. Never the text a step expected, its purpose or its expectation (the planner read the diff).
- **Output**: `"pages":[{"quote","source","page","assertions"}]` beside `probes`; ids `intent-page-<n>` (`checkIntentProbes` `browserIntents`). Dropped with the reason when the quote is not in its source, the page is not a planned page, an assertion reads a selector that page's probes do not read (exact string), a `textIncludes` label is not in its source, or the source is Kody's summary (it never explains; nothing else a page check does, so none is kept).
- **Closed set** (`contracts/browser-intent.ts`), read on the text the selector held on the PR (`step.N.value`, innerText of its first match, clipped at 512 by the cell): `textIncludes` (the text contains a label the source quotes); `eachLineIncludes` (every non-empty line, one per row of a list, contains one of `anyOf`, case aside; empty fails; a clipped text is inconclusive). The `anyOf` values may be the author's (the text says "status" without listing them): a wrong guess fails the check and the difference stays a regression.
- **Never played**: a page check is read on each planned browser probe of its page (`browserIntentChecksFor`), on that probe's own PR rounds. Every assertion must hold on every PR round (pinned image, healthy); no step reading the selector, or an inconclusive one, explains nothing.
- **A failed assertion** is recorded beside the planned verdict (`statedIntents`), which keeps its regression: the comment lists it under "Not what the PR describes" and the title adds `· N not what the PR describes`.
- **Covered** (`decideBrowserIntent`), the narrowest definition: a `behavior_change` becomes `described_change` only when every differing field is covered:
  - `step.N.value`: step N is an `expectText` whose selector is an assertion's selector, or inside it. "Inside" is only a descendant or child of an id selector (`#orders li`, `#orders > li` under `#orders`): never a selector list, a sibling (`~`, `+`), or a descendant of a class or tag selector (the step's first match may sit in another element). A `getAttribute` step is never covered (the sentences state text, not attributes).
  - `steps` (each step's outcome): every position whose outcome differs is such a covered step, or a step the PR passed (`ok`) on every round that main never played (`fail:skipped` on every round: main stopped earlier at a covered step). A step the PR skipped or failed is not covered: it was not seen working.
  - `pixels.N`: set aside only beside at least one covered text field. A screenshot difference alone never makes anything intended, and never keeps a regression when every text step that differs is covered (the picture of a list that gained a column changes with it).
  - Anything else (another step's value, `network`, `console`, `dom`) is not covered: the finding stays a regression. When in doubt it stays a regression.

## Shown on the PR

A claim the app answered with 401/403 before the behavior it describes, where main did not reach the handler either, is not tested: it is counted apart (`authBlocked` on the report's intent) and listed as not tested, never as a mismatch, even when the claim asserts a 2xx. Main reached the handler when it answered any status but 401/403; a 404/405 counts as reached except on a route the diff adds (`decideNewEndpoint` already reads that route as `new_endpoint`). Where main reached it, the PR's 401/403 is an auth change, decided as usual (a failed 2xx claim, the gate's regression) and never listed as not tested. Only a comparison that found no failure of its own (`not_reproduced`, `pre_existing`, `new_endpoint`, `inconclusive`) is set aside as not tested; a gate `behavior_change` finding never is. A 2xx claim is still decided by its status, and fails on a 401/403, when the intent probe carried a declared role or a credential header (they carry neither yet: the author writes no role and the request templates drop credential headers), or when its sentence says the request needs no authentication (`claimsNoAuth`: "no longer requires a login", "public", "anonymous", "without a token"; never "signed-in users", "with a valid token" or a sentence that also says a request is refused); such a failed claim also drops the "add a role" hint from the entry point's not-tested line. A claim that states the 401/403 itself is decided by it. `authBlocked` is a new optional field of the strict `ReportIntentSchema`: deploy the product (the API and `apps/worker`) before the runtime-worker.

A claim whose PR answer is an HTML page on every round, on a request no entry point of the diff backs (`unmapped`), is neither held nor failed: the app's page server answered (a single-page app serves its index for any path, main the same page but for the bundle's hash), not the route the text names (`pageServed` in `stated-intent.ts`). Seen live 2026-12-19: `GET /till/history` sent to a dashboard got its `index.html`, 200 on both sides, and a claim of 401 was published as "not what the PR describes".

The author never quotes a sentence about the problem the PR fixes (`quotesProblem` in `planner/intent-author.ts`, and a rule of its prompt): one under a heading such as Motivation, Context, Problem, Bug or Steps to reproduce (in English or Portuguese), behind a bold label of that kind, or one reporting what was seen before the change ("seen in production", "visto em produção", "currently"). What it says the app answers is the bug the PR removes; asserted on the PR, it flags the fix as a mismatch (the same Run: "`GET /till/history` responde 401" from a PR's motivation, on the PR that stops that 401).

A section "Not what the PR describes" lists each failed assertion: the quoted sentence, the request, and the expected and received values. A line counts the assertions that held. A described change is listed with its sentence.

## Done when

On a corpus of 20 bug/correct pairs (the 8 kr-shop PRs plus 12 more on kr-shop and kr-nextjs, same description on both sides): at least 3 of 4 bugs caught, 0 correct PRs flagged, and no regression the gate catches today lost.
