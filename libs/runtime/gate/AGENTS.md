# libs/runtime/gate

The verdict of one probe: a pure function that compares the normalized fields of the observer's steps on the base and the PR and answers `more_rounds` or a verdict (`finding`, `not_reproduced`, `pre_existing`, `inconclusive`, `new_endpoint`, and from the intent oracle `intent_mismatch`, `described_change`). It runs inside the runtime-worker's Run workflow (`apps/runtime/src/worker/run/`), round after round; the Run's verdict is `libs/runtime/run` `decideRunVerdict` over these.

## Owns
- `gate.ts` `decideProbe`: the order of checks (input, image, both sides, health, masking, agreement, expectation, difference), described in [`libs/runtime/README.md`](../README.md) "gate".
- `gate.ts` `decideNewEndpoint`: a route the diff adds is new behavior, not a regression, whatever the PR answers under 500 (its own 404 included).
- `intended-change.ts` `decideIntendedChange`: a difference the diff spells out literally is marked intended.
- `intended-change.ts` `decideNewQueryParam`: a query parameter main never read, which an added row of the route's file starts reading and the PR's description names (`?name=`), refused by the PR with 400 or 422 where main answered 2xx, is marked intended (new behavior, like a route the diff adds). Needs the file's content; any kept or removed row that reads it or hands the whole query on keeps the finding.
- `intended-change.ts` `decideDescribedRefusal` and `decideDescribedAdditions`: decide from the diff and the description together, never from the intent author's turn (which can fail and leave a Run with no stated intent). A refusal: main answered 4xx, the PR the same 4xx on every round, one added row of the route's file holds that status, names every other differing key and holds the PR's message, and the description names the status with a differing key in backticks or the message in quotes. An addition: the status is the same and every differing leaf is added; each added key is in backticks in the description and an added row names it; each added element has only keys main's elements have or the description names, and a string value that is a word of the description and that an added row holds. A changed or removed value, a 5xx, a 2xx refusal or anything the description does not name keeps the finding.
- `intended-change.ts` `decideDescribedAcceptance`: a request main refused that the PR serves, decided from the description and the diff, never from the intent author's turn (its request can be guessed from prose and not be the app's). Main answered the same 4xx on every round, the PR the same 2xx, and only the status and its body differ; the description names main's status and a `key: value` in backticks that the probe's request carries with that very value (JSON body at any depth, or query); one change block of a file that is not a test or a document compares the key against another value on a removed row and against that value on an added row (`quantity < 1` → `quantity < 0`). Any file of the diff counts, as for the additions: the check often lives in a module the route only calls. Another value, another status, a 5xx or a diff that does not move that comparison keeps the finding.
- `stated-intent.ts` `decideStatedIntent` (docs/runtime/intent-oracle.md): an intent probe's assertions, quoted from the PR's text, read on the PR side's rounds (`intentAnswerOfFields` rebuilds the JSON from the compared fields). A failed one on an intent probe is `intent_mismatch` in place of a comparison that found no failure of its own; all held on a `behavior_change` whose every differing field they read, with no 5xx, is `described_change`; when they read a 2xx status the PR changed to and not the whole body that changed with it (none of it, or part of it where main answered no 2xx), `inconclusive`. On a planned probe of the same request it only explains or leaves that success inconclusive. `statedIntentHolds` is an intent probe's `expectedHolds`. `statedIntentChecksFor`: a planned probe gets every assertion of an intent probe of its request, else the rules over response fields (`isRouteInvariant`) of those of its method and route, which only explain. Its `rules` argument takes the rule-only intents (never played, never a twin, checks marked `ruleOnly`); an intent path's whole `{{name}}` segment is one path parameter (`intentRouteOf`).
- `stated-intent.ts` also splits a finding's leaves (`run/leaf-changes.ts` `leafChanges`, computed after the gate, never renaming a field): a leaf is described when a passed assertion reads that path or one above it by whole segments (array indexes included), so a finding names the undescribed leaves and all described is a `described_change`; `leavesOfFinding` gives a finding with no stated intent its leaves. Each described leaf carries `by` (`description`, or `diff` when `intended-change.ts` `leafSpelledByDiff` finds the string swap in a change block of a file the route reaches; the diff describes a leaf only when no passed assertion reads any leaf of the finding, so a typo beside the described leaf stays undescribed). Each described leaf carries `by` (`description`, or `diff` when `intended-change.ts` `leafSpelledByDiff` finds the string swap in a change block of a file the route reaches; the diff describes a leaf only when no passed assertion reads any leaf of the finding, so a typo beside the leaf the description names stays the finding).
- `probe-fields.ts`: an observer result as the fields the gate compares (`normalizeFields`, `effectiveCompare`, `expectedHolds`); `html-fields.ts` for an HTML body.
- `stability.ts`: the versioned stability history read as a policy (ADR-050): `NORMALIZER_VERSION` (bump when a compared field's name or normalization changes; older history is then ignored), `stabilityPolicyFor` (history → base rounds, known unstable fields, the `snapshot` every verdict records), `baseUnstableFields` (what a Run writes: base rounds only, never the PR's, S-36), `probeKeyOf` (the probe shape history is kept by). The store is `apps/runtime/src/worker/run/pg-stability-history.ts`.
- `gate.ts` `markUnbackedClaims`: what the agent says it proved stays `unverified` unless a step backs it.
- `kept-check.ts`: a kept check's outcome (docs/runtime/kept-checks.md §5): `keptCheckStaleness` (main's healthy rounds answer 404/405 where it answered otherwise when kept: `route_gone`; fail the kept expectation in every round: `baseline_changed`) and `keptCheckOutcomeOf` (the final verdict after intent as `failed`, `intended`, `passed` or `inconclusive`; stale wins).
- `gate.ts` `GateStep.given`: a step whose given requests failed. Failing on main is `inconclusive`; failing on the PR in every round (passing on main) is a `finding` on the field `given`; on some rounds only is `inconclusive`. `stability.ts` `probeKeyOf` takes the given requests: the same route with other given requests is another check.

## Does not own
- Running probes and resets: the runtime-worker (`apps/runtime/src/worker/run/`) and the cell's observer (`apps/runtime-cell/internal/observer`).
- The Run's verdict, its check conclusion and wording: `libs/runtime/run`, `libs/runtime-publish`.
- Writing the intent probes: `libs/runtime/planner/intent-author.ts`. The assertion set and its parser: `libs/runtime/contracts/probe-assertions.ts`.

## Rules and limits
- A gate verdict is not yet a published one: `libs/runtime/run/side-outcome.ts` seals it with a proof of what each side was observed to be (a lost machine, `vmHealth` other than `ok`, is never decisive: `GateStep` carries no record that the app itself died); a `finding` the gate decides on a lost PR machine reaches the Run as `inconclusive` until a cell-side app-died field exists.
- Pure: no I/O, no clock, no text read as an instruction. Only fields of steps the observer produced on the pinned image decide.
- Anything it cannot decide is `inconclusive`; nothing unknown becomes `not_reproduced`.
- A decisive field (no dot: `status`, `exit`, `json`…) that varies on the base is never masked away. At most 5 fields masked for the base's variance and its history; past that the probe is `inconclusive`, unless the `status` is stable on main and stably different on the PR (a create route turned refusal), which then decides. Fields only the PR carries that vary between its rounds are masked on top of those, and only once a decisive field already differs on every PR round, so a finding's `maskedFields` can list more than 5. When the PR's rounds disagree, a compared field the base agrees on (or one only the PR carries, with the same value on every PR round) that differs from the base on every PR round is a finding, and the fields that vary only between the PR's rounds are masked (v-core N1); without one the probe asks for more rounds, then ends `inconclusive`. 4 rounds per side by default.
- A JSON leaf that times the answer itself (`isTimingField`: `responseTime`, `latency`, `elapsed`, `uptime`, with a unit suffix) is masked when every round of both sides answered it as a number, and does not count toward the 5; one that is missing or stops being a number stays compared. `duration` or `timeout` can be the app's data and are compared.
- Times the environment seeded at boot (`seeded-clock.ts` `movedWithTheBoot`): a `data-only` reset restores a copy of them, so each side repeats its own on every round. A field is masked, and does not count toward the 5, when every leaf of it that differs is a time (ISO with its zone, or epoch milliseconds) and every such time of the answer moved by one distance: within a second of each other, 15 minutes at most, not whole seconds. Anything else that differs in the field, a deadline moved by whole seconds or one time that moved differently stays compared. A time written inside a text (`21:46`) has no milliseconds to tell it by: it must have moved as far as the two apps were ready apart (`readyAt`), and be the minutes before each was ready (`textMovedWithTheBoot`).
- History only makes the gate more careful: `knownUnstableFields` are masked (decisive ones make it `inconclusive`, they count toward the ceiling), and a PR that differs only on one of them gets more base rounds, then `inconclusive`; a probe with unstable history starts with 3 base rounds instead of 2.
- An intent probe's 401/403 is "not tested" (`INTENT_AUTH_REFUSED`) only where main never reached the handler (it answered 401/403, or 404/405 on a route the diff adds: `addedByDiff`), the probe carried no role or credential header, and the sentence does not say the request needs no login (`claimsNoAuth`); and only over a verdict that found no failure of its own (`MISMATCH_OVER`), never over a gate `finding` (docs/runtime/intent-oracle.md).
- Pixel-only differences never fail a check (`inconclusive` with the visual question).
- A stated intent explains a difference only when every differing field is one a passed assertion reads (an array: an `every` on it with a length on it, or an `every` whose sentence says "only"; `includes` explains nothing) (a status that changed to an asserted refusal (4xx) carries its body; any other status explains the status only, and a 2xx the status changed to, with a changed body no assertion reads (or, main answering no 2xx, that held assertions read only in part), is `inconclusive` (`unprovenSuccess`, docs/runtime/intent-oracle.md); a path through an array index reads only the leaf it names, never the whole array: the leaves decide, `run/leaf-changes.ts`), on every PR round, with no 5xx; a failed one never turns a 5xx, a lost machine or an error on a new endpoint into a mismatch.
- An intended change needs an explanation specific to what the probe read: the status, JSON numbers, booleans and null, and literals under 4 characters or without a letter are never explained; a one-word JSON value must be a whole string literal on a changed row that names its key in key position (`role: "x"`, `"role": "x"`, `role = "x"`), never inside another string; comments (rows, block comments and Python docstrings, followed through the hunk and from the file's content when it came, and the part of a row after its comment opens), test files and project documents explain nothing; and only the file the covered route is declared in explains (`reachableFiles`: never the agent's `via`, a file no route reaches, a doc or a `.txt`) (`intended-change.ts`, v-core N2).

## Where new code goes
- A new kind of compared field: `probe-fields.ts` (its normalization) and the masking rules in `gate.ts`, with a case in `gate.spec.ts`.
- A new verdict or finding kind: `libs/runtime/contracts/enums` first, then the gate, then the publisher's wording and the web's labels.

## Tests
- `node node_modules/jest/bin/jest.js --runInBand libs/runtime/gate` (pure, no services).

<!-- module-map:start (generated by scripts/runtime/module-docs.mjs; do not edit) -->

## Module map

Files (14, tests apart): `browser-intent.ts`, `gate.ts`, `html-fields.ts`, `index.ts`, `intended-change.ts`, `intent-judge.ts`, `kept-check.ts`, `probe-fields.ts`, `reworded-message.ts`, `screen-lines.ts`, `seeded-clock.ts`, `stability.ts`, `stated-intent.ts`, `varying-leaves.ts`

Imports these Runtime modules:

- [`libs/runtime/contracts`](../contracts/AGENTS.md)
- [`libs/runtime/entry-points`](../entry-points/AGENTS.md)
- [`libs/runtime/probe`](../probe/AGENTS.md)
- [`libs/runtime/redaction`](../redaction/AGENTS.md)
- [`libs/runtime/run`](../run/AGENTS.md)

Imported by:

- [`apps/runtime/src/hub/claims`](../../../apps/runtime/src/hub/claims/AGENTS.md)
- [`apps/runtime/src/shared/persistence`](../../../apps/runtime/src/shared/persistence/AGENTS.md)
- [`apps/runtime/src/worker/agent`](../../../apps/runtime/src/worker/agent/AGENTS.md)
- [`apps/runtime/src/worker/intent`](../../../apps/runtime/src/worker/intent/AGENTS.md)
- [`apps/runtime/src/worker/run`](../../../apps/runtime/src/worker/run/AGENTS.md)
- [`apps/runtime/src/worker/setup`](../../../apps/runtime/src/worker/setup/AGENTS.md)
- [`libs/runtime/api/application/use-cases`](../api/application/use-cases/AGENTS.md)
- [`libs/runtime/contracts`](../contracts/AGENTS.md)
- [`libs/runtime/run`](../run/AGENTS.md)

<!-- module-map:end -->
