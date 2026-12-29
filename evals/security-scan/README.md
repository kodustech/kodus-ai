# security-scan

> - **Answers:** Of the published vulnerabilities in a repository, how many does a security scan capped at a few dollars report, and of what it reports, how much is real?
> - **Runs:** on demand, before a change to the scan ships (`libs/security-scan/`).
> - **Run it:** `node evals/security-scan/run.js --model=deepseek-v4-flash@fireworks [--cases=<id,...>] [--budget=3] [--sandbox=local|e2b] [--gate]`
> - **Gate:** `--gate` fails a language whose precision is below `targets.json`; a language with too few judged findings is not measured (exit 2).
> - **Cost:** one scan per case, stopped at `--budget` dollars of the model (default $3), 14 cases.

Each case is a repository at a commit with published advisories (VulnGym v0.1.5, Tencent, CC-BY-4.0, https://github.com/Tencent/VulnGym; the cases kept in `vulngym-cases.json` are the advisories whose class the scan looks for: authorization, injection, SSRF, data exposure). The runner calls production's `SecurityScanEngine.run`, the same call the job makes, over production's sandbox (`--sandbox=e2b` also runs the reproduction tests), with the model routed the way an org's BYOK model is routed (`evals/shared/model-route.js`) and the job's spend meter.

A finding matches an advisory when it is of the advisory's class and lands in a file of the advisory's path (the vulnerable operation, the entry point or a step between) within 15 lines; another class at the same place goes to a person like any off-list finding. `--rescore` matches a saved run again with the current rule. Recall is the share of in-scope advisories matched. Precision needs a judgment the dataset cannot give: a finding off the list may be a real vulnerability nobody published. The result lists every off-list finding with its key; a person reads the code and records `real` or `false` under that key in `adjudications.json`. Precision is (matched + judged real) over (matched + judged); unjudged findings are reported, never counted. A sample is enough: the gate needs `minJudgedPerLanguage` judged findings per language (`targets.json`).

What a green number does not prove: the cases are TypeScript, Python and Go. The scan's heuristics cover every language kodus-graph parses; a language with no case here is not measured.

As the job does, the runner reads each area with one investigator for all its
classes (`libs/security-scan/domain/investigation.ts`); a class it does not
conclude gets an agent of its own.

## Runner boundaries and saved judgments

The eval calls production's engine, fingerprint function and `SCAN_MAX_UNITS`.
It does not run the database job or 20-minute sandbox hand-offs; one sandbox
holds a case until it finishes or reaches the same request-level spend cap.
Production persists the plan, progress, identities and conservative spend
between slices; processor contract tests cover that boundary. Local runs
attach no reproduction test; use `--sandbox=e2b` to execute it.
Per-repository results include map errors, coverage and calls by task. A green
wiring smoke requires completed lenses and a verifier call, not only a map.

VulnGym scoring assigns a finding to at most one advisory and an advisory to
at most one finding, including `--rescore`. Unassigned findings need judgment.
Judgment keys include the start line. A verdict also requires the exact
class/path/line-range/symbol/title/description digest, judge, date and raw run
hash; another claim at the same key stays unjudged. Records under
`_metadata.judgments[key]` retain their own verdicts and may be an array when
different measured claims share a key. The legacy verdicts lacked source runs,
lines and judge provenance and were removed instead of guessed; their count
is recorded in `adjudications.json`. New judgments must record the source
result's hash, judge and date in `_metadata`. Scores before this migration
are not comparable to scores after it without rescoring the original output.

`--set=negative` scans the pinned candidate library controls in `clean-controls.json`
with the same engine and limits. `--gate` fails if a control reports a finding;
inspect that finding against its pinned source before labelling it false.
Runs record the engine commit, dirty state, dataset hashes, served model and
measurement time. `--rescore` keeps the original measurement provenance.

The UUID candidate contains a confirmed uniqueness defect, so its original
expected-zero diagnostic is retained but cannot certify a clean negative.
The preregistered supplemental case is xxhash. A valid-negative check selects
`--cases=is-control,itsdangerous-control,xxhash-control`; UUID must still be
measured and its real/false reports retained separately, including in any
aggregate precision report. Inspect every finding before assuming a control
is clean; adding this case does not replace any historical measurement.

`--set=llm` scans the repositories written for the AI features lens
(`llm-cases.json`): four vulnerable cases (a model tool that refunds any
order, an outside email that steers a mail-sending tool, a secret in a system
prompt, an MCP server that serves any caller) and a twin of each that fixes
it. Run `--set=llm-vulnerable` for recall and `--set=llm-twins --gate` for the
twins, which must come back clean on every lens.

`--set=rules` scans the repositories written for the rule-abuse lens
(`rule-cases.json`): a one-time coupon credited twice by two requests at once,
partial refunds above what was paid, an unpaid order that hands out its
license and a negative quantity, each with a twin that fixes it, plus two
controls (the rule held only by a primary key in the migration, and code that
states no rule). Run `--set=rules-vulnerable` for recall and
`--set=rules-twins --gate` for false alarms. The set turns on
`API_SECURITY_SCAN_RULE_ABUSE`, which is off in the product until this is
measured. Classes of an area run one after another, so a small `--budget` can
end before this one starts: `--only-class=rule_abuse` keeps the planner's plan
and runs only this class. `plannedFiles` in the result says where the planner
asked for it; a case where it is empty did not measure the class.

One run on DeepSeek V4.1 Flash (2026-12-28, US$0.19 with `--only-class`): 4 of
4 bugs found, nothing reported on the four twins or on the rule a primary key
enforces; the planner asked for no file in `rule-ts-no-rule-stated`. In
whole scans of the same four (two of them with the switch off) the other
classes reported each bug under `authz` or `injection`, which the score counts
as missed because it matches by class.

`--set=breach` scans a multi-tenant panel (`breach-cases.json`) with a query
written over several lines, one joined from parts and a read across tenants,
and a twin that fixes each. It does not cover the attack-chain step, which
runs in the job, nor the searches of `application/safeguard-sweep.ts`, which
their spec covers without a model.

`--set=all --cases=<ids>` puts vulnerable cases and clean controls in one
bounded queue (default two repositories at a time); avoid parallel runner
processes sharing a provider key. Each completed case is saved immediately to
`<output>.partial`, explicitly marked as an incomplete measurement. SIGINT or
SIGTERM cancels through production's engine signal. The final result retains
provider failure counts and failed units. A case with exhausted HTTP 429
retries is not a clean measurement: its output is retained, but more than 5%
such cases exits 2. Rescoring cannot remove that infrastructure failure.
Scoring hashes are captured when the runner starts, not after a long run.

## On what a production scan reported (`own-scan.js`)

> - **Answers:** Of what a real scan reported, does the scan's independent check refute what people judged false, keep what they judged real and set the severity they judged; and does the root-cause comparison fold the issues people judged one bug without folding different bugs?
> - **Runs:** on demand, before a change to the verifier (`application/scan-verifier.ts`) or the root-cause comparison (`application/scan-consolidation.ts`, `domain/root-cause.ts`) ships.
> - **Run it:** `node evals/security-scan/own-scan.js --dataset=<labelled scan.json> --model=deepseek-v4-flash@fireworks [--stages=verify,consolidate] [--limit=N]`
> - **Gate:** none yet; exit 2 when more than 5% of the findings were not measured.
> - **Cost:** one verifier run per labelled finding (about $0.02 each on DeepSeek V4 Flash) plus one comparison per issue with a candidate.

The dataset is a production scan's stored issues with a judged verdict, expected severity and duplicate clusters. It describes real vulnerabilities of the scanned repository, possibly unfixed, so it never lives in this public repository: Kodus keeps its own in the private `kodustech/kodus-eval-runs` (`gold/deep-scan-<repo>-<version>.json`, with the judges and dates). The verify stage calls `SecurityScanEngine.verifyReported`, the check a scan runs on each finding before it ships, over production's sandbox at the scanned commit; the consolidate stage calls `consolidateOpenIssues`, what the end of a scan runs over a repository's open issues. Folds outside a labelled cluster are listed for a person to read: a cluster the first-pass labels missed, or a wrong fold.

## Linked repositories

`MODEL=deepseek-v4.1-flash@litellm node evals/security-scan/linked.js [alone|vuln|safe]` scans `linked/orders`, a service that trusts the identity headers its gateway sets, three times: alone, linked to `linked/gateway` (keeps a client-sent `X-Tenant-Id` and `X-User-Role`) and linked to `linked/gateway-safe` (drops them). The gateways are cloned from local mirrors through production's linked-repository access, the way a scan with "Read linked repositories while auditing" clones them. It passes when the vulnerable gateway ships the header spoof at high or above, citing the gateway's middleware, in at most two issues, and the safe gateway ships no header spoof above low. `OUT=<file>` keeps the full result. `scanRepository({ linked: [{ repo, ref, url?, token?, instructions }] })` in `scan-repo.js` does the same for any repository.

## Decoys (`--set=decoys`)

> - **Answers:** On small repositories with one real defect and a safe look-alike beside it, how many real spots does a scan find, and how many look-alikes does it report?
> - **Runs:** on demand, before a change to the planner, the budget or the lens prompts ships (`libs/security-scan/`).
> - **Run it:** `node evals/security-scan/run.js --set=decoys --gate [--budget=1] [--output=<run.json>]`
> - **Gate:** exit 2 when a lens failed or the limit cut a case in (not measured), 1 when the share of decoys reported is above `decoys.decoyHitMax` or the share of real spots found is below `decoys.pairedRecallMin` (`targets.json`), else 0. The table lists, per family, real found, decoys reported, real spot skipped (no lens read the real file) and spend per case.
> - **Cost:** 12 repositories of a few files each, one scan per case.

`decoys-cases.json` holds the repositories (inline files, no fetch, no customer code, no sandbox reproduction): authorization (scoped read, UI-only guard), injection (concatenation, shell), secrets (provider key beside a placeholder, a masked value, a test fixture and an env template; a default the deploy overrides, which may be listed at lower severity), cookies, generated files and sinks two files from the entry. Each decoy names its file, line window, class, a one-line reason it is safe, and two reviewers; `pending` marks a second review not yet given. Provider-shaped values are written as `%%NAME%%` and built when the run starts.

A finding is a decoy hit by location and class only, never by its text, so reworded findings score the same and the saved judgments in `adjudications.json` are untouched. A decoy hit never consumes the real advisory next to it, even inside the 15-line window; a finding on a line of the real spot stays a real match.

Compare two arms (three or more saved runs each): `node evals/security-scan/run.js --compare=a1.json,a2.json,a3.json --against=b1.json,b2.json,b3.json` prints the advisories lost and gained, and the ones found less often; it exits 1 on any lost and 2 under three repeats per arm. A change that adds a decoy-set loss to the baseline should not ship by default.

What this is, and is not: the decoys measure recall on paired spots and the decoy hit rate. They are a determinism check, not a proof for a prompt change without a paid run. The recall floor stays `null` in `targets.json`; `decoys.js` refuses to enable one until two recorded runs agree within one advisory. The two decoy floors are starting values with no paid run behind them. The paid run that settles whether a change lowered recall is this set only, about 12 repositories x 3 repeats x 2 arms on deepseek-v4-flash, estimated under USD 15 (not measured).

## Scoreboard

One fixed, free number set per round: `node evals/security-scan/scoreboard.js <export.json> [--json] [--md] [--gate]`. It needs no model and no network and writes nothing. The export is `{scan, fixJobs, cloudReports}`, one scan as the API stores it.

It prints three numbers, each with the list behind it (`where`, `rule`, `path`, `count`, `rowKey`; never file text or a secret-looking value):

1. Harmful or unproven advice: an instruction that orders a step that cannot be undone (remove, delete, rotate, revoke, rewrite history, narrow, drop a permission) with no stored evidence that it is needed. A sentence behind a condition ("if it holds a token...") is not an order.
2. False greens: a place that reads clean, pass, none or 0 for something that was not read, was read in part, or was cut.
3. Six daily questions (affected by a package, what to fix first, is the release safe, what changed, which cloud resource and Terraform file, which secrets are real), each scored answered, answered with a stated gap, or not answerable, with the stored field that decided it.

The export holds structured data, not the prose built in code, so the script loads the product's builders from `libs/security-scan` and rebuilds the copy. Each item says `copy: stored` or `copy: rebuilt at <commit>`: compare two rounds only at one commit. A new copy builder must be added to `buildModel` in `scoreboard.js`, or it escapes the check. The overview's outcome summary (fixed, not counted as fixed, deferred; `libs/security-scan/domain/outcome-summary.ts`) is scored when the export also carries the repository's findings as `issues` and its accepted checks as `acceptedRisks`; without them it has nothing to say and adds no line. `--gate` exits 1 when number 1 or 2 is above 0. Rules and their tests: `scoreboard-rules.js`, `scoreboard.test.js`; handmade regression cases for advice found wrong: `scoreboard-fixtures/`; one baseline per round: `scoreboard-baseline.md`.
