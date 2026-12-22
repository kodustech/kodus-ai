"use client";

import { useEffect, useState } from "react";
import NextLink from "next/link";
import { RuntimeDisclosure } from "@components/runtime/disclosure";
import { RuntimeSection, RuntimeSubsection } from "@components/runtime/section";
import { Button } from "@components/ui/button";
import { Label } from "@components/ui/label";
import { Switch } from "@components/ui/switch";
import { toast } from "@components/ui/toaster/use-toast";
import type { SuiteCiEvent, SuiteCiPolicy } from "@libs/runtime/contracts/suite-ci-events";
import {
    ENVIRONMENT_SECTION,
    environmentHref,
} from "@services/runtime/model/environment";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
    environmentSuiteFacts,
    selectionBanner,
    SUITE_EXAMPLES,
    SUITE_TUNING_EXAMPLE,
    suiteTuningLines,
    type SuiteTuningLine,
} from "@services/runtime/model/suite";
import {
    useEnvironmentSuite,
    useResumeSuiteSelection,
    useUpdateEnvironmentSettings,
} from "@services/runtime/queries";
import { CopyIcon, LightbulbIcon, TriangleAlertIcon } from "lucide-react";

import { SuiteCiEvents } from "../../../_components/suite-ci-events";

// Settings, e2e suite (docs/runtime/e2e-suites.md section 13). The recipe owns what the command is, the shard ceiling and the gate: they are
// shown here and edited in `.kodus/workspace.yaml`. The environment owns two switches. Selection is the Runtime's state (the shadow check can
// pause it), so "Resume selection" and the selection switch ask the Runtime and this screen reads the answer back.

const copyYaml = async (text: string) => {
    try {
        await navigator.clipboard.writeText(text);
        toast({ variant: "success", title: "YAML copied" });
    } catch {
        toast({
            variant: "danger",
            title: "Couldn't copy",
            description: "Select the text and copy it instead.",
        });
    }
};

const YamlBlock = ({ label, text }: { label: string; text: string }) => (
    <div className="relative">
        <pre
            aria-label={label}
            className="bg-card-lv2 text-text-primary overflow-x-auto rounded-lg p-3 pr-10 font-mono text-xs">
            {text}
        </pre>
        <button
            type="button"
            aria-label={`Copy ${label}`}
            onClick={() => void copyYaml(text)}
            className="text-text-tertiary hover:text-text-primary absolute top-2 right-2 rounded p-1">
            <CopyIcon aria-hidden className="size-4" />
        </button>
    </div>
);

/**
 * An environment whose recipe declares no suite (docs/runtime/e2e-suites.md section 3): how Flows start. Kodus writes the block
 * from the repository's CI during setup when it is sure; otherwise one block in the recipe turns it on, every tuning key optional.
 */
const SuiteSetupGuide = ({ environmentId }: { environmentId: string }) => {
    const [runner, setRunner] = useState<(typeof SUITE_EXAMPLES)[number]["runner"]>("cypress");
    const example = SUITE_EXAMPLES.find((e) => e.runner === runner) ?? SUITE_EXAMPLES[0];
    return (
        <RuntimeSection
            id="e2e-suite"
            title="Flows"
            description="Run this repository's own e2e suite on every pull request, spread over several hosts, with failures compared against main.">
            <ol className="text-text-secondary grid list-decimal gap-2 pl-5 text-sm">
                <li>
                    Kodus reads your CI workflow when it sets the environment up. When it finds one Cypress or Playwright job it adds
                    the <code>suite:</code> block to the recipe for you, and the recipe page says which job it came from.
                </li>
                <li>
                    No block yet? Add one to the recipe. Only the runner, the command and the spec glob are needed;{" "}
                    <code>{"{specs}"}</code> is where Kodus puts each host&apos;s spec files.
                </li>
                <li>Save. The next pull request runs it; hosts and batches are sized from measured times.</li>
            </ol>
            <div role="radiogroup" aria-label="Runner" className="flex flex-wrap gap-2">
                {SUITE_EXAMPLES.map((e) => (
                    <button
                        key={e.runner}
                        type="button"
                        role="radio"
                        aria-checked={runner === e.runner}
                        onClick={() => setRunner(e.runner)}
                        className={`rounded-full border px-3 py-1 text-xs ${runner === e.runner ? "border-primary-light text-text-primary" : "border-card-lv3 text-text-secondary"}`}>
                        {e.label}
                    </button>
                ))}
            </div>
            <YamlBlock label={`${example.label} suite block`} text={example.yaml} />
            <RuntimeDisclosure title="Optional tuning" summary="hosts, batch size, time caps">
                <p className="text-text-secondary pb-3 text-xs">
                    Every key below is optional; left out, Kodus decides from measured spec and start times. Applied when the
                    recipe is committed or saved in Kodus.
                </p>
                <YamlBlock label="Optional tuning keys" text={SUITE_TUNING_EXAMPLE} />
            </RuntimeDisclosure>
            <NextLink
                href={environmentHref(environmentId, ENVIRONMENT_SECTION.recipe)}
                className="text-primary-light text-sm font-medium underline-offset-2 hover:underline">
                Add it to the recipe
            </NextLink>
        </RuntimeSection>
    );
};

const TuningHints = ({ lines }: { lines: SuiteTuningLine[] }) => (
    <ul className="flex flex-col gap-3" aria-label="Suggestions from measured runs">
        {lines.map((l) => (
            <li key={l.title} className="border-card-lv3 flex gap-3 rounded-xl border p-4">
                <LightbulbIcon aria-hidden className="text-primary-light size-4 shrink-0" />
                <div className="flex min-w-0 flex-1 flex-col gap-2">
                    <p className="text-text-primary text-sm font-semibold">{l.title}</p>
                    <p className="text-text-secondary text-sm">{l.body}</p>
                    {l.yaml && <YamlBlock label={`Suggested YAML: ${l.title}`} text={l.yaml} />}
                </div>
            </li>
        ))}
    </ul>
);

/** How long the screen waits, reading again, for the Runtime to apply a resume. */
const RESUME_WAIT_MS = 30_000;
const RESUME_POLL_MS = 2_000;

const SelectionPaused = ({
    environmentId,
    canManage,
    title,
    body,
    awaiting,
    onResumed,
}: {
    environmentId: string;
    canManage: boolean;
    title: string;
    body: string;
    awaiting: boolean;
    onResumed: () => void;
}) => {
    const resume = useResumeSuiteSelection();
    return (
        <section
            aria-label="Selection paused"
            className="border-warning/30 bg-warning/10 flex flex-wrap items-start gap-4 rounded-xl border p-5">
            <TriangleAlertIcon
                aria-hidden
                className="text-warning size-5 shrink-0"
            />
            <div className="flex min-w-0 flex-1 basis-80 flex-col gap-1">
                <p className="text-text-primary text-sm font-semibold">
                    {title}
                </p>
                <p className="text-text-secondary text-sm">{body}</p>
            </div>
            {canManage && (
                <Button
                    size="md"
                    variant="secondary"
                    loading={resume.isPending || awaiting}
                    onClick={() =>
                        resume.mutate(environmentId, {
                            onSuccess: () => {
                                onResumed();
                                toast({
                                    variant: "success",
                                    title: "Resuming spec selection",
                                    description:
                                        "The Runtime applies it in a moment; the next pull request is selected again.",
                                });
                            },
                            onError: (error) =>
                                toast({
                                    variant: "danger",
                                    title: "Couldn't resume selection",
                                    description: runtimeErrorMessage(error, {
                                        fallback: "Try again in a moment.",
                                        403: "Only the owner of the organization can change it.",
                                    }),
                                }),
                        })
                    }>
                    Resume selection
                </Button>
            )}
        </section>
    );
};

const Switches = ({
    environmentId,
    selection,
    ci,
    canManage,
}: {
    environmentId: string;
    selection: boolean;
    ci: {
        github?: boolean;
        events?: SuiteCiEvent[];
        policy?: SuiteCiPolicy;
        enabled: boolean;
        source: "environment" | "deployment";
    };
    canManage: boolean;
}) => {
    const [selectionOn, setSelectionOn] = useState(selection);
    const [ciOn, setCiOn] = useState(ci.enabled);
    const update = useUpdateEnvironmentSettings();

    const savePatch = (
        patch: {
            suiteSelection?: boolean;
            suiteCi?: boolean;
            suiteCiEvents?: SuiteCiEvent[];
            suiteCiPolicy?: SuiteCiPolicy | null;
        },
        rollback: () => void,
    ) => {
        update.mutate(
            { environmentId, ...patch },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        title: "Flows settings saved",
                        description:
                            "They apply to the next pull request event.",
                    }),
                onError: (error) => {
                    rollback();
                    toast({
                        variant: "danger",
                        title: "Couldn't save Flows settings",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                            403: "Only the owner of the organization can change it.",
                        }),
                    });
                },
            },
        );
    };

    const handleSelectionChange = (next: boolean) => {
        if (!canManage || update.isPending || next === selectionOn) return;
        const previous = selectionOn;
        setSelectionOn(next);
        savePatch({ suiteSelection: next }, () => setSelectionOn(previous));
    };

    const handleCiChange = (next: boolean) => {
        if (!canManage || update.isPending || next === ciOn) return;
        const previous = ciOn;
        setCiOn(next);
        savePatch({ suiteCi: next }, () => setCiOn(previous));
    };

    return (
        <div className="flex flex-col gap-5">
            <div className="flex items-start justify-between gap-4">
                <div className="flex flex-col gap-0.5">
                    <Label htmlFor="suite-ci" className="text-sm">
                        Run Flows automatically
                    </Label>
                    <p className="text-text-secondary max-w-xl text-xs">
                        Publish Flow results as a check on selected PR events.
                        You can still request Flows with <code>@kody proof --all</code> when off.
                        {ci.source === "deployment" &&
                            ` Default: ${ci.enabled ? "on" : "off"}.`}
                    </p>
                </div>
                <Switch
                    id="suite-ci"
                    size="sm"
                    checked={ciOn}
                    onCheckedChange={handleCiChange}
                    disabled={!canManage || update.isPending}
                />
            </div>
            {ciOn && (
                <SuiteCiEvents
                    key={JSON.stringify([environmentId, ci.events, ci.policy])}
                    github={ci.github}
                    events={ci.events}
                    policy={ci.policy}
                    disabled={!canManage || update.isPending}
                    savePatch={savePatch}
                />
            )}
            <div className="flex items-start justify-between gap-4">
                <div className="flex flex-col gap-0.5">
                    <Label htmlFor="suite-selection" className="text-sm">
                        Run only the specs the change reaches
                    </Label>
                    <p className="text-text-secondary max-w-xl text-xs">
                        Use main coverage to run only specs reached by the PR
                        diff. Turn off to run the full suite on every PR.
                    </p>
                </div>
                <Switch
                    id="suite-selection"
                    size="sm"
                    checked={selectionOn}
                    onCheckedChange={handleSelectionChange}
                    disabled={!canManage || update.isPending}
                />
            </div>
            {!canManage && (
                <p className="text-text-tertiary text-xs">
                    Only the owner of the organization can change it.
                </p>
            )}
        </div>
    );
};

export const EnvironmentSuiteSection = ({
    environmentId,
    canManage,
}: {
    environmentId: string;
    canManage: boolean;
}) => {
    const [awaiting, setAwaiting] = useState(false);
    const query = useEnvironmentSuite(
        environmentId,
        awaiting ? RESUME_POLL_MS : false,
    );
    const suite = query.data;
    const braked = !!suite?.selection.brake;

    useEffect(() => {
        if (!awaiting) return;
        if (!braked) return void setAwaiting(false);
        const timer = setTimeout(() => setAwaiting(false), RESUME_WAIT_MS);
        return () => clearTimeout(timer);
    }, [awaiting, braked]);

    // A read that failed does not break the page; an environment whose recipe declares no suite gets the guide to add one.
    if (!suite) return null;
    if (!suite.recipe) return <SuiteSetupGuide environmentId={environmentId} />;
    const banner = selectionBanner(suite.selection);
    const facts = environmentSuiteFacts(suite);
    const runner = facts[0]?.value;
    const hosts = suite.recipe.maxHosts ?? suite.recipe.shards;
    const automatic = suite.recipe.tuning === "automatic";
    const hints = suiteTuningLines(suite.hints);
    return (
        <RuntimeSection
            id="e2e-suite"
            title="Flows"
            description={`Kody runs this repository's specs${runner ? ` with ${runner}` : ""} and compares failures with main.`}>
            {banner && (
                <SelectionPaused
                    environmentId={environmentId}
                    canManage={canManage}
                    title={banner.title}
                    body={banner.body}
                    awaiting={awaiting}
                    onResumed={() => setAwaiting(true)}
                />
            )}
            <RuntimeSubsection title="How it runs">
                <Switches
                    key={`${suite.selection.enabled}:${suite.ci.enabled}:${suite.ci.source}`}
                    environmentId={environmentId}
                    selection={suite.selection.enabled}
                    ci={suite.ci}
                    canManage={canManage}
                />
            </RuntimeSubsection>
            {hints.length > 0 && (
                <RuntimeSubsection
                    title="Suggestions from measured runs"
                    description="What the stored spec times say the recipe could change. Nothing changes until you edit the recipe.">
                    <TuningHints lines={hints} />
                </RuntimeSubsection>
            )}
            <RuntimeDisclosure
                title="From the recipe"
                summary={[
                    runner,
                    hosts !== undefined
                        ? `${automatic ? "automatic, " : ""}up to ${hosts} hosts`
                        : null,
                    facts.find((f) => f.label === "Last baseline on main")
                        ?.value,
                ]
                    .filter(Boolean)
                    .join(" · ")}>
                <div className="flex items-center justify-between gap-2 pb-3">
                    <span className="text-text-tertiary text-xs">
                        Configured in the environment recipe (command, specs,
                        shards, batch and gate).
                    </span>
                    <NextLink
                        href={environmentHref(
                            environmentId,
                            ENVIRONMENT_SECTION.recipe,
                        )}
                        className="text-primary-light shrink-0 text-xs font-medium underline-offset-2 hover:underline">
                        Edit recipe
                    </NextLink>
                </div>
                <dl className="grid gap-4 sm:grid-cols-2">
                    {facts.map((f) => (
                        <div key={f.label} className="flex flex-col gap-0.5">
                            <dt className="text-text-tertiary text-xs">
                                {f.label}
                            </dt>
                            <dd
                                className={
                                    f.mono
                                        ? "text-text-primary font-mono text-xs break-words"
                                        : "text-text-primary text-sm"
                                }>
                                {f.value}
                            </dd>
                        </div>
                    ))}
                </dl>
            </RuntimeDisclosure>
        </RuntimeSection>
    );
};
