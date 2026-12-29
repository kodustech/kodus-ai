import { BROWSER_REFUSAL_WORDS } from "@libs/runtime/run/browser-refusal-words";
import { stoppedByUndelivered, undeliveredOf } from "@libs/runtime/run/run-diagnosis";

import type { ProbeVerdict, RuntimeRun, RunUncovered } from "../contracts";
import {
    blockerKindLabel,
    isUnreachableOnly,
    RUN_PATH_OUTCOME_META,
    type Tone,
} from "../labels";
import { baseVersionLabel } from "./base-version";
import { code, codeList, type RichText } from "./rich-text";
import type { RunPath, RunPaths } from "./run-paths";

// "What Kody tested": one row per path of the PR with a plain state, the
// reason when it was not tested and, for a blocker, what to add. Built from
// the paths (run-paths.ts) and, when the API serves it, the report's
// `uncovered` reasons.

export type CoverageMark =
    "same" | "regression" | "intended" | "new" | "untested";

export type CoverageRow = {
    key: string;
    entryPoint: string;
    /** What the row shows: the entry point, or what a probe outside this PR's paths sent. */
    route: string;
    outsideDiff: boolean;
    /** The changed file this route reaches, by Kody's mapping (not coverage of the file). */
    via?: string;
    alsoVia?: string[];
    mark: CoverageMark;
    label: string;
    tone: Tone;
    /** One line: "200 on main · 200 on this PR", or why it was not tested. */
    detail: RichText;
    /** Where the developer can remove the blocker. */
    action?: { href: string; label: string };
    /** The tested path, for its evidence; absent for an entry point no probe reached. */
    path?: RunPath;
};

const UNCOVERED_REASON: Record<RunUncovered["reason"], string> = {
    no_probe: "No check reached it.",
    pre_existing:
        "The same failure was observed on both versions. This path was exercised but could not be cleared.",
    not_reached: "No request reached it during the test.",
    inconclusive:
        "Kody could not get a comparison that holds on both versions. Open the evidence for why.",
    unverified: "Kody could not verify the result.",
    blocker: "Something the app needs was missing.",
};

/** Why the planner left an entry point with no probe (the report's noProbeCause), for a developer. */
const NO_PROBE_CAUSE_REASON: Record<
    NonNullable<RunUncovered["noProbeCause"]>,
    string
> = {
    plan_failed: "No test for this file: Kody could not make a test plan for this Run.",
    // A report that carries the planner's closed cause says it (DECLINED_CAUSE_REASON); this is the line of one that does not.
    planner_declined: "No test for this file: Kody could not test it.",
    explored_no_probe:
        "No test for this file: Kody explored the app but found no request that reaches it.",
    no_probe_submitted: "No test for this file: the test plan had no test for it.",
    validation_only:
        "Not tested: every request to it was refused the same way (same 4xx) on both sides, before the changed code ran.",
    // Read only when the entry has no checked service and port; with them untestedReason names the exact recipe line.
    target_not_exposed:
        "No test for this file: the service that serves it is not exposed in the recipe.",
    // Read only when the entry has no checked service name; with it untestedReason names the service.
    service_not_booted:
        "Not tested: this file belongs to a service this environment does not boot. Turn it on in the setup file (the compose profile that switches it off) to test it.",
};

/** Why the planner declined a file, by its closed cause (the report's declinedCause): fixed words, never the planner's text. */
const DECLINED_CAUSE_REASON: Record<
    NonNullable<RunUncovered["declinedCause"]>,
    string
> = {
    no_request_reaches: "No test for this file: Kody judged that no request can reach it.",
    could_not_trace: "No test for this file: Kody could not find the request that reaches it.",
    needs_login:
        "No test for this file: the request that reaches it needs a login and Kody had no Header / Token test account it could use for it. Add or check one under Test Accounts & Auth on the environment page (email and password accounts sign in Flows, not probes).",
    port_not_target:
        "No test for this file: Kody judged it is served on a port the environment's recipe does not expose. Check which port serves it and that it is listed under services.expose in the recipe, then run again.",
    job_only:
        "No test for this file: only a queue, a scheduled job, an LLM call or a webhook no service of the environment serves reaches it, so no probe can reach it from outside. Check it by hand, or through the request that enqueues it.",
    other: "No test for this file: Kody could not test it.",
};

/** The first try after a reset that hit a cold app, said on the side it happened. */
export const coldStartNote = (
    coldStart: RunPath["coldStart"],
    baseLabel: string,
): string | undefined => {
    const sides = new Set((coldStart ?? []).map((c) => c.side));
    if (!sides.size) return undefined;
    const where =
        sides.size === 2
            ? `on ${baseLabel} and on this PR`
            : sides.has("base")
              ? `on ${baseLabel}`
              : "on this PR";
    return `The first try after the reset hit a cold app ${where} and was ignored.`;
};

/** Why a probe that ran could not decide, by its verdict. */
const UNDECIDED_REASON: Partial<Record<ProbeVerdict["verdict"], string>> = {
    inconclusive: UNCOVERED_REASON.inconclusive,
    blocker: "Something the app needs was missing, so the check could not run.",
    unverified: UNCOVERED_REASON.unverified,
    intent_mismatch: "The PR's answer is not what its description says; this does not fail the check.",
};

const reasonLabel = (reason: RunUncovered["reason"], baseLabel: string) =>
    reason === "inconclusive"
        ? `Kody could not get a comparison that holds on ${baseLabel} and this PR. Open the evidence for why.`
        : UNCOVERED_REASON[reason];

const environmentHref = (environmentId: string) =>
    `/runtime/environments/${encodeURIComponent(environmentId)}`;

/** Why an entry point could not be cleared, and what to do about it. */
export const untestedReason = (
    uncovered: RunUncovered | undefined,
    environmentId: string,
    baseLabel = baseVersionLabel(),
    undeliveredAccounts?: string[],
): Pick<CoverageRow, "detail" | "action"> => {
    if (!uncovered) return { detail: [UNCOVERED_REASON.no_probe] };
    // The account exists and the machines never got it: the words of the Run's card, and nothing to add.
    const undelivered = stoppedByUndelivered(uncovered, undeliveredAccounts) ? undeliveredOf({ undeliveredAccounts }) : undefined;
    if (undelivered) return { detail: [`Not tested: ${undelivered.causeText}. ${undelivered.fix}`] };
    const blocker = uncovered.blocker;
    if (uncovered.reason === "inconclusive" && uncovered.inconclusiveCause === "not_authenticated")
        return uncovered.refusedRole
            ? {
                  detail: [
                      `Not tested: Kody sent the ${uncovered.refusedRole} test account and the app refused it with 401 or 403. Its token may have expired or not reach this route.`,
                  ],
                  action: {
                      href: environmentHref(environmentId),
                      label: "Check the test account",
                  },
              }
            : {
                  detail: [
                      "Not tested: the probe could not authenticate (the app refused it with 401 or 403). Add a Header / Token test account under Test Accounts & Auth (email and password accounts sign in Flows, not probes), or a role in the setup file.",
                  ],
                  action: {
                      href: environmentHref(environmentId),
                      label: "Add a test account",
                  },
              };
    if (
        uncovered.reason === "inconclusive" &&
        uncovered.inconclusiveCause === "browser_not_played" &&
        uncovered.browserRefusal
    ) {
        // The same sentences the PR comment says (libs/runtime/run/browser-refusal-words.ts); the category is a closed word.
        const words = BROWSER_REFUSAL_WORDS[uncovered.browserRefusal];
        return {
            detail: [`Not tested: ${words.what}. ${words.fix}`],
            action: {
                href: environmentHref(environmentId),
                label: "Open the environment",
            },
        };
    }
    if (
        uncovered.reason === "inconclusive" &&
        uncovered.inconclusiveCause === "probe_not_sent" &&
        uncovered.probeNotSent
    )
        // The worker's own words (a role, the recipe's login or a given request it could not prepare); they name a field
        // and a variable, never a value. The same cause the PR comment says.
        return {
            detail: [
                `Not tested: Kody could not prepare the probe, so it never sent it: ${uncovered.probeNotSent}`,
            ],
            action: {
                href: environmentHref(environmentId),
                label: "Open the environment",
            },
        };
    if (uncovered.reason === "inconclusive" && uncovered.inconclusiveCause === "route_not_served")
        return {
            detail: [
                `Not tested: ${baseLabel} and this PR both answered 404 or 405 to a route the changed code declares, so the app Kody booted does not serve it. The recipe may start an older build or another app: set the environment up again, and if it still answers 404 or 405, check the recipe's start command.`,
            ],
            action: {
                href: environmentHref(environmentId),
                label: "Open the environment",
            },
        };
    const target = uncovered.unreachableTarget;
    if (uncovered.reason === "no_probe" && uncovered.noProbeCause === "target_not_exposed" && target)
        // The same sentence the PR comment says (libs/runtime/contracts/enums.ts exposeNeedSentence); service and port are checked fields.
        return {
            detail: [
                "Kody needs service ",
                code(target.service),
                ` port ${target.port} exposed; add `,
                code(`- { service: ${target.service}, port: ${target.port}, kind: http }`),
                " to ",
                code("services.expose"),
                " of the recipe.",
            ],
            action: {
                href: environmentHref(environmentId),
                label: `Expose ${target.service}:${target.port}`,
            },
        };
    if (uncovered.reason === "no_probe" && uncovered.noProbeCause === "service_not_booted" && uncovered.notBootedService)
        // The same sentence the PR comment says (render-runtime-comment.ts); the service name is a checked field.
        return {
            detail: [
                "This file belongs to the ",
                code(uncovered.notBootedService),
                " service, which this environment does not boot. Turn it on in the setup file (the compose profile that switches it off) to test it.",
            ],
            action: {
                href: environmentHref(environmentId),
                label: "Open the environment",
            },
        };
    if (uncovered.reason === "no_probe" && uncovered.noProbeCause === "planner_declined" && uncovered.declinedCause)
        return {
            detail: [DECLINED_CAUSE_REASON[uncovered.declinedCause]],
            ...(uncovered.declinedCause === "needs_login"
                ? { action: { href: environmentHref(environmentId), label: "Open the environment" } }
                : {}),
        };
    if (uncovered.reason === "no_probe" && uncovered.noProbeCause)
        return { detail: [NO_PROBE_CAUSE_REASON[uncovered.noProbeCause]] };
    if (uncovered.reason !== "blocker" || !blocker)
        return { detail: [reasonLabel(uncovered.reason, baseLabel)] };
    if (blocker.kind === "missing_env" && blocker.name)
        return {
            detail: [
                "Needs ",
                code(blocker.name),
                ", which this environment does not have.",
            ],
            action: {
                href: environmentHref(environmentId),
                label: `Add ${blocker.name}`,
            },
        };
    // A member's PR the environment's recipe does not boot: never matched against another service.
    if (blocker.kind === "other_repo" && blocker.alias)
        return {
            detail: [
                "The setup file does not boot ",
                code(blocker.alias),
                ". Add it to ",
                code("services.needs"),
                " in .kodus/workspace.yaml on the default branch.",
            ],
            action: {
                href: environmentHref(environmentId),
                label: "Open the environment",
            },
        };
    return {
        detail: [`Blocked: ${blockerKindLabel(blocker.kind).toLowerCase()}.`],
        action: {
            href: environmentHref(environmentId),
            label: "Open the environment",
        },
    };
};

const answersLine = (path: RunPath, baseLabel: string) =>
    path.answers
        ? `${path.answers.main} on ${baseLabel} · ${path.answers.pr} on this PR`
        : path.summary;

const MARK: Record<RunPath["outcome"], CoverageMark> = {
    regression: "regression",
    new_endpoint_error: "regression",
    new_endpoint: "new",
    intended: "intended",
    could_not_test: "untested",
    pre_existing: "same",
    same: "same",
};

export const coverageRows = (
    runPaths: Pick<RunPaths, "paths" | "untested">,
    run: Pick<
        RuntimeRun,
        | "environmentId"
        | "uncovered"
        | "undeliveredAccounts"
        | "probes"
        | "findings"
        | "baseBranch"
        | "state"
        | "check"
    >,
): CoverageRow[] => {
    const recordedBaseLabel = baseVersionLabel(run);
    // A "Review as code" Run stored before reports carried the planner's cause: every file it declined is one no
    // request reaches (the worker sets that check only then), so its rows say so, as the chip and headline do.
    const unreachableOnly = isUnreachableOnly(run);
    const uncoveredBy = new Map(
        (run.uncovered ?? []).map((u) => [
            u.entryPoint,
            unreachableOnly &&
            u.reason === "no_probe" &&
            u.noProbeCause === "planner_declined" &&
            !u.declinedCause
                ? { ...u, declinedCause: "no_request_reaches" as const }
                : u,
        ]),
    );
    const verdictOf = new Map(
        [...(run.findings ?? []), ...(run.probes ?? [])].map((p) => [
            `${p.probeId}::${p.entryPoint}`,
            p.verdict,
        ]),
    );
    const pathRows: CoverageRow[] = runPaths.paths.map((path): CoverageRow => {
        const baseLabel = path.baseLabel ?? recordedBaseLabel;
        const meta = RUN_PATH_OUTCOME_META[path.outcome];
        const base = {
            key: `${path.probeId}::${path.entryPoint}`,
            entryPoint: path.entryPoint,
            route: path.route,
            outsideDiff: path.outsideDiff,
            ...(path.via ? { via: path.via } : {}),
            ...(path.alsoVia ? { alsoVia: path.alsoVia } : {}),
            mark: MARK[path.outcome],
            label: meta.label,
            tone: meta.tone,
            path,
        };
        const fields = path.differingFields.filter((f) => f !== "status");
        switch (path.outcome) {
            case "could_not_test": {
                const fromReport = uncoveredBy.get(path.entryPoint);
                if (fromReport)
                    return {
                        ...base,
                        ...untestedReason(
                            fromReport,
                            run.environmentId,
                            baseLabel,
                            run.undeliveredAccounts,
                        ),
                    };
                const verdict = verdictOf.get(base.key);
                return {
                    ...base,
                    detail: [
                        (verdict === "inconclusive"
                            ? reasonLabel("inconclusive", baseLabel)
                            : verdict && UNDECIDED_REASON[verdict]) ??
                            UNCOVERED_REASON.unverified,
                    ],
                };
            }
            case "pre_existing":
                return {
                    ...base,
                    detail: [
                        `${answersLine(path, baseLabel)} · fails the same way on ${baseLabel}, so this PR did not cause it`,
                    ],
                };
            case "new_endpoint":
                return {
                    ...base,
                    detail: [
                        `${answersLine(path, baseLabel)} · a route this PR adds; ${baseLabel} has no such route, so this is new behavior, not a regression`,
                    ],
                };
            case "new_endpoint_error":
                return {
                    ...base,
                    detail: [
                        `${answersLine(path, baseLabel)} · the route this PR adds fails; ${baseLabel} has no such route to compare with`,
                    ],
                };
            case "intended":
                return {
                    ...base,
                    detail: fields.length
                        ? ["Differs in ", ...codeList(fields)]
                        : [answersLine(path, baseLabel)],
                };
            default:
                return {
                    ...base,
                    detail: [answersLine(path, baseLabel)],
                };
        }
    });
    const rows: CoverageRow[] = pathRows.map((row) => {
        const cold = coldStartNote(row.path?.coldStart, row.path?.baseLabel ?? recordedBaseLabel);
        return cold ? { ...row, detail: [...row.detail, ` · ${cold}`] } : row;
    });
    for (const u of runPaths.untested) {
        const meta = RUN_PATH_OUTCOME_META.could_not_test;
        rows.push({
            key: `untested::${u.entryPoint}`,
            entryPoint: u.entryPoint,
            route: u.entryPoint,
            outsideDiff: false,
            mark: "untested",
            label: meta.label,
            tone: meta.tone,
            ...untestedReason(
                uncoveredBy.get(u.entryPoint),
                run.environmentId,
                recordedBaseLabel,
                run.undeliveredAccounts,
            ),
        });
    }
    return rows;
};
