"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { Label } from "@components/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import {
    Sheet,
    SheetClose,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
    SheetTrigger,
} from "@components/ui/sheet";
import { FlaskConical, GitPullRequest, Shield, X } from "lucide-react";

import {
    simulatedRuntime,
    type RuntimePolicyDraft,
    type SimulatedRisk,
} from "./runtime-policy-preview";
import { modeLabel, type useReviewRouting } from "./use-review-routing";

const riskLabels = {
    found: "Risk found",
    clear: "No risk found",
    unavailable: "Assessment unavailable",
    disabled: "Risk assessment is off",
};
const samplePrs = {
    ready: { label: "#42 · Fix checkout response validation", ready: true },
    setup: { label: "#43 · Update pickup options", ready: false },
};
const runtimeLabels = {
    off: "Off",
    manual: "On request · @kody runtime",
    automatic: "Runs automatically",
};

export function RoutingPrPreview({
    routing,
    riskModel,
    runtime,
}: {
    routing: ReturnType<typeof useReviewRouting>;
    riskModel: string;
    runtime: RuntimePolicyDraft;
}) {
    const [scenario, setScenario] =
        useState<Exclude<SimulatedRisk, "disabled">>("found");
    const [sample, setSample] = useState<keyof typeof samplePrs>("ready");
    const pr = samplePrs[sample];
    const risk = routing.active ? scenario : "disabled";
    const mode = routing.effectiveMode(
        risk === "found"
            ? routing.riskFound
            : risk === "clear"
              ? routing.noRisk
              : routing.configuredDefault,
    );
    const ultraUnavailable =
        mode === "ultra" &&
        (!routing.ultraEnabled || !routing.ultraAllowed || !routing.ultraSet);
    const runtimeOutcome = simulatedRuntime(runtime, risk);
    const setupRequired = !pr.ready && runtimeOutcome !== "off";
    const results = [
        {
            icon: Shield,
            label: "Risk assessment",
            result: riskLabels[risk],
            detail: routing.active ? riskModel : undefined,
        },
        {
            icon: GitPullRequest,
            label: "Code review",
            result: ultraUnavailable ? "Ultra cannot run" : modeLabel(mode),
            detail: ultraUnavailable
                ? "Check the Ultra settings under Models."
                : routing.modelFor(mode),
        },
        {
            icon: FlaskConical,
            label: "Proof",
            result: setupRequired
                ? "Setup required"
                : runtimeLabels[runtimeOutcome],
            detail: setupRequired
                ? "The environment must be ready for a Run."
                : runtime.policy === "risk" &&
                    (risk === "unavailable" || risk === "disabled")
                  ? "Uses the risk assessment fallback."
                  : undefined,
        },
    ];

    return (
        <Sheet>
            <SheetTrigger asChild>
                <Button
                    type="button"
                    size="md"
                    variant="helper"
                    leftIcon={<FlaskConical />}>
                    Preview on a PR
                </Button>
            </SheetTrigger>
            <SheetContent className="w-full overflow-y-auto sm:max-w-[30rem]">
                <SheetHeader className="border-card-lv3 border-b pb-4">
                    <div className="flex items-center justify-between gap-4">
                        <SheetTitle>Preview on a PR</SheetTitle>
                        <SheetClose asChild>
                            <Button
                                type="button"
                                variant="helper"
                                size="icon-sm"
                                aria-label="Close preview">
                                <X />
                            </Button>
                        </SheetClose>
                    </div>
                    <SheetDescription>
                        Simulates this scope’s draft settings on a sample PR.
                    </SheetDescription>
                </SheetHeader>
                <div className="space-y-4 px-6 py-5">
                    <div className="space-y-2">
                        <Label htmlFor="routing-preview-pr">Pull request</Label>
                        <Select
                            value={sample}
                            onValueChange={(value) =>
                                setSample(value as keyof typeof samplePrs)
                            }>
                            <SelectTrigger id="routing-preview-pr">
                                <SelectValue>{pr.label}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                                {Object.entries(samplePrs).map(
                                    ([key, entry]) => (
                                        <SelectItem key={key} value={key}>
                                            {entry.label}
                                        </SelectItem>
                                    ),
                                )}
                            </SelectContent>
                        </Select>
                        <p className="text-text-secondary text-xs">
                            Checkout environment ·{" "}
                            {pr.ready ? "Ready" : "Setup required"}
                        </p>
                    </div>
                    <div className="space-y-2">
                        <Label htmlFor="routing-preview-risk">
                            Risk result
                        </Label>
                        <Select
                            value={risk}
                            onValueChange={(value) =>
                                setScenario(value as typeof scenario)
                            }
                            disabled={!routing.active}>
                            <SelectTrigger id="routing-preview-risk">
                                <SelectValue>{riskLabels[risk]}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                                {Object.entries(riskLabels)
                                    .filter(([value]) => value !== "disabled")
                                    .map(([value, label]) => (
                                        <SelectItem key={value} value={value}>
                                            {label}
                                        </SelectItem>
                                    ))}
                            </SelectContent>
                        </Select>
                    </div>
                    <dl
                        aria-live="polite"
                        className="border-card-lv3 bg-card-lv1 divide-card-lv3 divide-y rounded-xl border">
                        {results.map(
                            ({ icon: Icon, label, result, detail }) => (
                                <div
                                    key={label}
                                    className="grid grid-cols-[1rem_minmax(0,1fr)] gap-x-3 px-4 py-3">
                                    <Icon
                                        aria-hidden
                                        className="text-text-secondary mt-0.5 size-4"
                                    />
                                    <div>
                                        <dt className="text-sm font-semibold">
                                            {label}
                                        </dt>
                                        <dd className="text-text-secondary mt-0.5 text-sm">
                                            {result}
                                        </dd>
                                        {detail && (
                                            <dd className="text-text-tertiary mt-1 text-xs">
                                                {detail}
                                            </dd>
                                        )}
                                        {label === "Code review" &&
                                            risk === "unavailable" && (
                                                <dd className="text-text-tertiary mt-1 text-xs">
                                                    Automatic approval stays
                                                    blocked.
                                                </dd>
                                            )}
                                    </div>
                                </div>
                            ),
                        )}
                    </dl>
                </div>
            </SheetContent>
        </Sheet>
    );
}
