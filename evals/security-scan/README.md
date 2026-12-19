# security-scan

> - **Answers:** Of the published vulnerabilities in a repository, how many does a security scan capped at a few dollars report, and of what it reports, how much is real?
> - **Runs:** on demand, before a change to the scan ships (`libs/security-scan/`).
> - **Run it:** `node evals/security-scan/run.js --model=deepseek-v4-flash@fireworks [--cases=<id,...>] [--budget=3] [--sandbox=local|e2b] [--gate]`
> - **Gate:** `--gate` fails a language whose precision is below `targets.json`; a language with too few judged findings is not measured (exit 2).
> - **Cost:** one scan per case, stopped at `--budget` dollars of the model (default $3), 14 cases.

Each case is a repository at a commit with published advisories (VulnGym v0.1.5, Tencent, CC-BY-4.0, https://github.com/Tencent/VulnGym; the cases kept in `vulngym-cases.json` are the advisories whose class the scan looks for: authorization, injection, SSRF, data exposure). The runner calls production's `SecurityScanEngine.run`, the same call the job makes, over production's sandbox (`--sandbox=e2b` also runs the reproduction tests), with the model routed the way an org's BYOK model is routed (`evals/shared/model-route.js`) and the job's spend meter.

A finding matches an advisory when it is of the advisory's class and lands in a file of the advisory's path (the vulnerable operation, the entry point or a step between) within 15 lines; another class at the same place goes to a person like any off-list finding. `--rescore` matches a saved run again with the current rule. Recall is the share of in-scope advisories matched. Precision needs a judgment the dataset cannot give: a finding off the list may be a real vulnerability nobody published. The result lists every off-list finding with its key; a person reads the code and records `real` or `false` under that key in `adjudications.json`. Precision is (matched + judged real) over (matched + judged); unjudged findings are reported, never counted. A sample is enough: the gate needs `minJudgedPerLanguage` judged findings per language (`targets.json`).

What a green number does not prove: the cases are TypeScript, Python and Go. The scan's heuristics cover every language kodus-graph parses; a language with no case here is not measured.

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
