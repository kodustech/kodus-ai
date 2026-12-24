"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { Link } from "@components/ui/link";
import { toast } from "@components/ui/toaster/use-toast";
import type {
    AppliedBlockerFix,
    BlockerFix,
    BlockerGroup,
    MachineSizePreset,
} from "@services/runtime/contracts";
import { blockerKindLabel } from "@services/runtime/labels";
import {
    membershipFixOf,
    settingsFixLink,
    type MembershipFixAction,
} from "@services/runtime/model/blockers";
import { repositoryChangeError } from "@services/runtime/model/environment-repositories";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { machineSizeChoiceLabel } from "@services/runtime/model/machine-size";
import {
    useAddEnvironmentRepository,
    useApplyBlockerFix,
    useUpdateEnvironmentSettings,
} from "@services/runtime/queries";
import {
    ArrowRightIcon,
    CheckIcon,
    ChevronRightIcon,
    CopyIcon,
    ExternalLinkIcon,
    GitPullRequestIcon,
    PlayIcon,
    PlusIcon,
} from "lucide-react";

import { RelativeTime } from "./relative-time";
import { StatusChip } from "./status-chip";

// A blocker as a card (docs §4, ADR-015): what blocked the environment in
// plain words, the log line that shows it, and the fixes in order, the first
// recommended. Every text comes from the catalog's templates; repository text
// is only the redacted evidence line, shown as code, never as markup (S-23).

const WHO_LABEL: Record<BlockerFix["who"], string> = {
    one_click: "One click",
    dev: "In your repository",
    kody: "Kody",
    settings: "In Kodus",
    kodus: "Kodus's side",
};
/** The chip of a fix made in Kodus's settings (settingsFixLink). */
const IN_KODUS_LABEL = "In Kodus";

/** Where a fix worked before (ADR-018), in a few words. */
export const learnedLabel = (l: NonNullable<BlockerFix["learned"]>) =>
    `Worked before ${l.scope === "org" ? "in your org" : "in this repository"}${l.helped > 1 ? ` (${l.helped}×)` : ""}`;

/** What the button of a fix says, or null when the dev makes it by hand. */
export const fixButtonLabel = (fix: BlockerFix): string | null => {
    if (fix.who === "one_click") return fix.label;
    if (fix.recipeDiff) return "Open the setup file PR";
    return null;
};

const appliedMessage = (out: AppliedBlockerFix) =>
    "pullRequest" in out
        ? {
              title: `Setup file PR #${out.pullRequest.number} opened`,
              description: "Merge it and the next setup boots with the change.",
          }
        : out.action === "approve_host"
          ? {
                title: `${out.host} allowed`,
                description: "A new setup has started with it.",
            }
          : {
                title: "Setup started again",
                description: "This page updates when it finishes.",
            };

const DiffBlock = ({ diff }: { diff: string }) => (
    <pre
        aria-label="Setup file change"
        className="bg-background overflow-x-auto rounded-md p-3 font-mono text-xs leading-5">
        {diff.split("\n").map((line, i) => (
            <span
                key={i}
                className={
                    line.startsWith("+") && !line.startsWith("+++")
                        ? "text-success block"
                        : line.startsWith("-") && !line.startsWith("---")
                          ? "text-danger block"
                          : "text-text-tertiary block"
                }>
                {line || " "}
            </span>
        ))}
    </pre>
);

/**
 * A fix about the environment's repositories: add the one the recipe needs
 * (it is connected), or connect it to Kodus first. The add is the same call
 * as the Repositories section's, so the card clears once it is in.
 */
const MembershipFixRow = ({
    environmentId,
    fix,
    action,
    recommended,
    canApply,
}: {
    environmentId: string;
    fix: BlockerFix;
    action: MembershipFixAction;
    recommended: boolean;
    canApply: boolean;
}) => {
    const add = useAddEnvironmentRepository();
    return (
        <li
            className="bg-card-lv1 flex flex-col gap-2 rounded-lg p-3"
            aria-label={fix.label}>
            <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{fix.label}</span>
                {recommended && (
                    <StatusChip tone="success">Recommended</StatusChip>
                )}
                <StatusChip tone="neutral">
                    {action.kind === "add"
                        ? WHO_LABEL.one_click
                        : IN_KODUS_LABEL}
                </StatusChip>
            </div>
            {fix.detail && (
                <p className="text-text-secondary text-sm">{fix.detail}</p>
            )}
            {action.kind === "connect" ? (
                <Link
                    href={action.href}
                    className="flex w-fit items-center gap-1 text-sm">
                    Connect {action.repository} to Kodus
                    <ArrowRightIcon className="size-3.5" aria-hidden />
                </Link>
            ) : (
                <div className="flex flex-col gap-1.5">
                    <div>
                        <Button
                            size="sm"
                            variant={recommended ? "secondary" : "helper"}
                            leftIcon={<PlusIcon />}
                            loading={add.isPending}
                            disabled={!canApply || add.isSuccess}
                            onClick={() =>
                                add.mutate(
                                    {
                                        environmentId,
                                        repositoryId: action.repositoryId,
                                        ...(action.alias
                                            ? { alias: action.alias }
                                            : {}),
                                    },
                                    {
                                        onSuccess: () =>
                                            toast({
                                                variant: "success",
                                                title: `${action.repository} added`,
                                                description:
                                                    "A new setup started with it. Runs keep the last good setup until it boots.",
                                            }),
                                    },
                                )
                            }>
                            {fix.label}
                        </Button>
                    </div>
                    {!canApply && (
                        <p className="text-text-tertiary text-xs">
                            Only the owner of the organization can add
                            repositories to an environment.
                        </p>
                    )}
                    {add.isError && (
                        <p role="alert" className="text-danger text-xs">
                            {repositoryChangeError(add.error)}
                        </p>
                    )}
                </div>
            )}
        </li>
    );
};

/** The size the environment is on and the next larger one the installation offers (machineSizeStepOf). */
export type MachineSizeStep = {
    current: MachineSizePreset;
    next?: MachineSizePreset;
};

/**
 * The larger-machine fix as one click: save the next size up, which starts the setup on it (the API answers
 * machineSizeSetup), the same as choosing it in the Machine size section. On the largest size offered it says so,
 * and the recipe fix is what is left.
 */
export const NextMachineSize = ({
    environmentId,
    step,
    recommended,
    canApply,
    setupInFlight,
}: {
    environmentId: string;
    step: MachineSizeStep;
    recommended: boolean;
    canApply: boolean;
    setupInFlight: boolean;
}) => {
    const update = useUpdateEnvironmentSettings();
    const { next } = step;
    if (!next)
        return (
            <p className="text-text-tertiary text-xs">
                {setupInFlight
                    ? // Just moved here: whether the build fits is what this setup finds out.
                      `The environment is being set up on ${machineSizeChoiceLabel(step.current)}. This page updates when it finishes.`
                    : `${machineSizeChoiceLabel(step.current)} is the largest size available here, so the build has to need less.`}
            </p>
        );
    const label = machineSizeChoiceLabel(next);
    return (
        <div className="flex flex-col gap-1.5">
            <p className="text-text-tertiary text-xs">
                The environment is on {machineSizeChoiceLabel(step.current)}.
            </p>
            <div>
                <Button
                    size="sm"
                    variant={recommended ? "secondary" : "helper"}
                    leftIcon={<PlayIcon />}
                    loading={update.isPending}
                    disabled={!canApply || setupInFlight || update.isSuccess}
                    onClick={() =>
                        update.mutate(
                            { environmentId, machineSize: next },
                            {
                                onSuccess: (res) => {
                                    const outcome = res?.machineSizeSetup;
                                    toast({
                                        variant: "success",
                                        title:
                                            outcome === "started"
                                                ? `Setting up on ${label}`
                                                : `${label} saved`,
                                        description:
                                            outcome === "started"
                                                ? "This page updates when it finishes. Runs use the new size once the setup is done."
                                                : outcome === "in_flight"
                                                  ? `A setup is already running, so this one did not start. When it ends, run the setup again to move to ${label}.`
                                                  : "Run the setup again to boot on it.",
                                    });
                                },
                                onError: (error) =>
                                    toast({
                                        variant: "danger",
                                        title: "Couldn't change the machine size",
                                        description: runtimeErrorMessage(error, {
                                            fallback: "Try again in a moment.",
                                            403: "Only the owner of the organization can change it.",
                                        }),
                                    }),
                            },
                        )
                    }>
                    {setupInFlight
                        ? SETUP_IN_FLIGHT_LABEL
                        : `Run the setup on ${label}`}
                </Button>
            </div>
        </div>
    );
};

const FixRow = ({
    environmentId,
    signature,
    fix,
    recommended,
    canApply,
    setupInFlight = false,
    machineSize,
}: {
    environmentId: string;
    signature: string;
    fix: BlockerFix;
    recommended: boolean;
    canApply: boolean;
    setupInFlight?: boolean;
    machineSize?: MachineSizeStep;
}) => {
    const apply = useApplyBlockerFix();
    const [pr, setPr] = useState<{ number: number; url: string }>();
    // An allow-host fix allows reads only; full access is a second, explained step (egress-allowlist.md §9).
    const [fullAccess, setFullAccess] = useState(false);
    const button = fixButtonLabel(fix);
    const setting = settingsFixLink(fix, environmentId);
    // A setup already on its way: another click would only start another machine for the same code.
    const waitsForSetup = setupInFlight && fix.action === "retry_setup";
    // Only the larger-machine fix: a size the provider account cannot hold asks for a smaller one (id smaller_machine).
    const resize = fix.id === "bump_machine" ? machineSize : undefined;

    const run = (mode?: "passthrough") =>
        apply.mutate(
            { environmentId, signature, fixId: fix.id, ...(mode ? { mode } : {}) },
            {
                onSuccess: (out) => {
                    if ("pullRequest" in out) setPr(out.pullRequest);
                    toast({ variant: "success", ...appliedMessage(out) });
                },
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Couldn't apply the fix",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                            403: "You need permission to manage this environment.",
                            503: "Kodus could not reach the Git platform. Check the Git integration and try again.",
                        }),
                    }),
            },
        );

    return (
        <li
            className="bg-card-lv1 flex flex-col gap-2 rounded-lg p-3"
            aria-label={fix.label}>
            <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{fix.label}</span>
                {recommended && (
                    <StatusChip tone="success">Recommended</StatusChip>
                )}
                <StatusChip tone="neutral">
                    {setting ? IN_KODUS_LABEL : WHO_LABEL[fix.who]}
                </StatusChip>
                {fix.learned && (
                    <StatusChip tone="info">
                        {learnedLabel(fix.learned)}
                    </StatusChip>
                )}
            </div>
            {fix.detail && (
                <p className="text-text-secondary text-sm">{fix.detail}</p>
            )}
            {fix.recipeDiff && <DiffBlock diff={fix.recipeDiff} />}
            {resize && (
                <NextMachineSize
                    environmentId={environmentId}
                    step={resize}
                    recommended={recommended}
                    canApply={canApply}
                    setupInFlight={setupInFlight}
                />
            )}
            {setting && !resize?.next && (
                <Link
                    href={setting.href}
                    className="flex w-fit items-center gap-1 text-sm">
                    {setting.label}
                    <ArrowRightIcon className="size-3.5" aria-hidden />
                </Link>
            )}
            {pr ? (
                <Link
                    href={pr.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-center gap-1 text-sm">
                    Setup file PR #{pr.number}
                    <ExternalLinkIcon className="size-3.5" />
                </Link>
            ) : (
                button && (
                    <div>
                        {/* The page's next step holds the one amber button: the recommended fix is emphasis without it. */}
                        <Button
                            size="sm"
                            variant={recommended ? "secondary" : "helper"}
                            leftIcon={
                                fix.recipeDiff ? (
                                    <GitPullRequestIcon />
                                ) : (
                                    <PlayIcon />
                                )
                            }
                            loading={apply.isPending}
                            disabled={!canApply || waitsForSetup}
                            onClick={() => run()}>
                            {waitsForSetup ? SETUP_IN_FLIGHT_LABEL : button}
                        </Button>
                        {fix.action === "approve_host" && !fix.id.startsWith("approve_full:") && (
                            <ApproveHostSecondStep
                                host={fix.host}
                                open={fullAccess}
                                onOpen={() => setFullAccess(true)}
                                onConfirm={() => run("passthrough")}
                                disabled={!canApply || apply.isPending}
                            />
                        )}
                    </div>
                )
            )}
        </li>
    );
};

/** The retry button while a setup is requested or running. */
export const SETUP_IN_FLIGHT_LABEL = "Setting up…";

/** What one click allows, and full access behind a second step with the risk said plainly. */
export const APPROVE_READS_ONLY_NOTE =
    "One click lets the app's machines only download from this host (GET and HEAD): they cannot upload or publish there. An image build still reaches it uninspected, as it reaches every allowed host.";
export const FULL_ACCESS_RISK =
    "Full access lets the code send anything to this host, an upload or a publish included, and Kodus cannot see what it sends. Use it only for an API the app must call to boot.";

const ApproveHostSecondStep = ({
    host,
    open,
    onOpen,
    onConfirm,
    disabled,
}: {
    host?: string;
    open: boolean;
    onOpen: () => void;
    onConfirm: () => void;
    disabled: boolean;
}) => (
    <div className="mt-2 flex flex-col gap-1.5">
        <p className="text-text-tertiary text-xs">{APPROVE_READS_ONLY_NOTE}</p>
        {open ? (
            <div role="alert" className="flex flex-col gap-1.5">
                <p className="text-warning text-xs">{FULL_ACCESS_RISK}</p>
                <div>
                    <Button size="sm" variant="secondary" disabled={disabled} onClick={onConfirm}>
                        Allow full access to {host ?? "this host"}
                    </Button>
                </div>
            </div>
        ) : (
            <div>
                <Button size="sm" variant="helper" disabled={disabled} onClick={onOpen}>
                    It needs to send data there
                </Button>
            </div>
        )}
    </div>
);

const CopyAgentPromptButton = ({ prompt }: { prompt: string }) => {
    const [copied, setCopied] = useState(false);
    const copy = async () => {
        try {
            await navigator.clipboard.writeText(prompt);
            setCopied(true);
            toast({
                variant: "success",
                title: "Prompt copied for your coding agent",
            });
            setTimeout(() => setCopied(false), 2000);
        } catch {
            toast({
                variant: "danger",
                title: "Couldn’t copy prompt",
            });
        }
    };
    return (
        <Button
            type="button"
            size="xs"
            variant="secondary"
            onClick={() => {
                copy().catch(() => undefined);
            }}>
            {copied ? (
                <CheckIcon aria-hidden className="size-3.5" />
            ) : (
                <CopyIcon aria-hidden className="size-3.5" />
            )}
            {copied ? "Copied" : "Copy prompt for agent"}
        </Button>
    );
};

export const BlockerCard = ({
    environmentId,
    group,
    canApply,
    setupInFlight = false,
    detailsHref,
    machineSize,
}: {
    environmentId: string;
    group: BlockerGroup;
    /** The viewer can manage the environment; otherwise the fixes are shown, not applied. */
    canApply: boolean;
    /** A setup is requested or running: "Run the setup again" waits for it instead of starting another. */
    setupInFlight?: boolean;
    detailsHref?: string;
    /** The environment's size and the next one offered: a larger-machine fix becomes one click. */
    machineSize?: MachineSizeStep;
}) => {
    const fixes = group.fixes ?? [];
    const isPlatform = group.kind === "platform";
    return (
        <article
            aria-label={group.title ?? group.signature}
            className="border-card-lv3/60 bg-card-lv1 flex flex-col gap-3.5 rounded-xl border p-4">
            <header className="flex flex-wrap items-start justify-between gap-3">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <h3 className="text-text-primary text-sm font-semibold">
                            {group.title ?? group.signature}
                        </h3>
                        <StatusChip tone={isPlatform ? "neutral" : "warning"}>
                            {blockerKindLabel(group.kind)}
                        </StatusChip>
                    </div>
                    <span className="text-text-tertiary text-xs">
                        Seen {group.count}×
                        {group.lastPr ? `, last on PR #${group.lastPr}` : ""} ·{" "}
                        <RelativeTime at={group.lastAt} />
                        {detailsHref && (
                            <>
                                {" · "}
                                <Link
                                    href={detailsHref}
                                    className="text-text-secondary hover:text-primary-light text-xs">
                                    Health
                                </Link>
                            </>
                        )}
                    </span>
                </div>
                {group.agentPrompt && (
                    <CopyAgentPromptButton prompt={group.agentPrompt} />
                )}
            </header>

            {group.evidence?.lines.length ? (
                isPlatform ? (
                    <details className="group border-card-lv3/50 bg-card-lv2/40 overflow-hidden rounded-lg border text-xs">
                        <summary className="hover:bg-card-lv2/60 flex cursor-pointer list-none items-center gap-1.5 px-3 py-2 outline-none transition-colors [&::-webkit-details-marker]:hidden">
                            <ChevronRightIcon
                                aria-hidden
                                className="text-text-tertiary size-3.5 shrink-0 transition-transform group-open:rotate-90"
                            />
                            <span className="text-text-secondary font-medium">
                                Technical details
                            </span>
                        </summary>
                        <pre className="border-card-lv3/45 bg-background/40 text-text-secondary max-h-40 overflow-auto border-t p-3 font-mono text-xs leading-5">
                            {group.evidence.lines.join("\n")}
                        </pre>
                    </details>
                ) : (
                    <div className="flex flex-col gap-1.5">
                        <span className="text-text-tertiary text-xs">
                            {group.evidence.service
                                ? `From the ${group.evidence.service} logs`
                                : "What the machine reported"}
                        </span>
                        <pre className="border-card-lv3/50 bg-card-lv2/65 text-text-secondary max-h-40 overflow-auto rounded-lg border p-3 font-mono text-xs leading-5">
                            {group.evidence.lines.join("\n")}
                        </pre>
                    </div>
                )
            ) : null}

            {group.tried?.length ? (
                <div className="flex flex-col gap-1">
                    <span className="text-text-tertiary text-xs">
                        Kody already tried
                    </span>
                    <ol
                        className="text-text-secondary flex list-decimal flex-col gap-0.5 pl-5 text-xs"
                        aria-label="Kody already tried">
                        {group.tried.map((t, i) => (
                            <li key={i}>{t}</li>
                        ))}
                    </ol>
                </div>
            ) : null}

            {fixes.length ? (
                <ol className="flex flex-col gap-2" aria-label="Fixes">
                    {fixes.map((fix, i) => {
                        const membership = membershipFixOf(fix);
                        return membership ? (
                            <MembershipFixRow
                                key={fix.id}
                                environmentId={environmentId}
                                fix={fix}
                                action={membership}
                                recommended={i === 0}
                                canApply={canApply}
                            />
                        ) : (
                            <FixRow
                                key={fix.id}
                                environmentId={environmentId}
                                signature={group.signature}
                                fix={fix}
                                recommended={i === 0}
                                canApply={canApply}
                                setupInFlight={setupInFlight}
                                machineSize={machineSize}
                            />
                        );
                    })}
                </ol>
            ) : (
                <p className="text-text-secondary text-sm">
                    There is nothing to apply: Kody stopped this on purpose.
                </p>
            )}
        </article>
    );
};
