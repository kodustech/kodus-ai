"use client";

import { useEffect, useState } from "react";
import { Button } from "@components/ui/button";
import { Label } from "@components/ui/label";
import { RadioGroup } from "@components/ui/radio-group";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";

const policies = {
    off: "Off",
    manual: "On request",
    risk: "When risk is found",
    automatic: "All eligible PRs",
} as const;

const summaries: Record<RuntimePolicy, string> = {
    off: "Proof is off for pull requests.",
    manual: "Runs only when someone authorized comments @kody runtime.",
    risk: "Runs automatically when risk is found, and stays on request otherwise.",
    automatic: "Runs automatically on every eligible pull request.",
};

export type RuntimePolicy = keyof typeof policies;
export type RuntimePolicyDraft = {
    policy: RuntimePolicy;
    fallback: "off" | "manual";
};
export type SimulatedRisk = "found" | "clear" | "unavailable" | "disabled";

const defaultPolicy: RuntimePolicyDraft = {
    policy: "risk",
    fallback: "manual",
};
const storageKey = "kodus:routing-policy-preview";

function readPolicy(key: string): RuntimePolicyDraft | undefined {
    try {
        const stored = sessionStorage.getItem(key);
        if (!stored) return undefined;
        const value = JSON.parse(stored) as Partial<RuntimePolicyDraft>;
        if (
            value.policy &&
            Object.hasOwn(policies, value.policy) &&
            (value.fallback === "off" || value.fallback === "manual")
        )
            return { policy: value.policy, fallback: value.fallback };
    } catch {
        // The preview can still be used when browser storage is unavailable.
    }
}

export function useRuntimePolicyPreview(
    requested: boolean,
    teamId: string | undefined,
    repositoryId: string,
) {
    const scopeKey = `${storageKey}:${teamId}:${repositoryId}`;
    const globalKey = `${storageKey}:${teamId}:global`;
    const [stored, setStored] = useState<{
        key: string;
        enabled: boolean;
        draft?: RuntimePolicyDraft;
        global: RuntimePolicyDraft;
    }>({ key: "", enabled: false, global: defaultPolicy });

    useEffect(() => {
        let enabled = requested;
        try {
            if (requested) sessionStorage.setItem(storageKey, "on");
            enabled = sessionStorage.getItem(storageKey) === "on";
        } catch {
            // The preview can still be used from its link.
        }
        setStored({
            key: scopeKey,
            enabled,
            draft: readPolicy(scopeKey),
            global: readPolicy(globalKey) ?? defaultPolicy,
        });
    }, [requested, scopeKey, globalKey]);

    const current = stored.key === scopeKey ? stored : undefined;
    const draft = current?.draft;
    const inherited = repositoryId !== "global" && draft === undefined;
    const value = draft ?? current?.global ?? defaultPolicy;
    const setValue = (next?: RuntimePolicyDraft) => {
        try {
            if (next) sessionStorage.setItem(scopeKey, JSON.stringify(next));
            else sessionStorage.removeItem(scopeKey);
        } catch {
            // Keep the change in memory for the current scope.
        }
        setStored({
            key: scopeKey,
            enabled: true,
            draft: next,
            global: current?.global ?? defaultPolicy,
        });
    };
    return {
        enabled: requested || !!current?.enabled,
        value,
        inherited,
        setValue,
    };
}

export function simulatedRuntime(
    { policy, fallback }: RuntimePolicyDraft,
    risk: SimulatedRisk,
) {
    if (policy !== "risk") return policy;
    if (risk === "found") return "automatic";
    if (risk === "clear") return "manual";
    return fallback;
}

import { cn } from "src/core/utils/components";

export function runtimePolicySummary(policy: RuntimePolicy) {
    return summaries[policy];
}

export function RuntimePolicyPreview({
    value,
    setValue,
    globalScope,
    inherited,
}: {
    value: RuntimePolicyDraft;
    setValue: (next?: RuntimePolicyDraft) => void;
    globalScope: boolean;
    inherited: boolean;
}) {
    return (
        <div className="flex flex-col gap-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <RadioGroup.Root
                    aria-label="When to run"
                    value={value.policy}
                    onValueChange={(policy) =>
                        setValue({ ...value, policy: policy as RuntimePolicy })
                    }
                    className="border-card-lv3/60 bg-background/70 inline-flex flex-wrap items-center gap-1 rounded-xl border p-1">
                    {Object.entries(policies).map(([policy, label]) => {
                        const active = value.policy === policy;
                        const isRisk = policy === "risk";
                        return (
                            <label
                                key={policy}
                                htmlFor={`runtime-policy-${policy}`}
                                className={cn(
                                    "relative flex cursor-pointer items-center gap-2 rounded-lg border px-3 py-1.5 text-xs font-medium whitespace-nowrap transition-colors sm:text-[13px]",
                                    active
                                        ? isRisk
                                            ? "border-primary-light/40 bg-primary-light/12 text-primary-light shadow-xs"
                                            : "border-card-lv3 bg-card-lv2 text-text-primary shadow-xs"
                                        : "text-text-tertiary hover:text-text-secondary border-transparent bg-transparent",
                                )}>
                                <RadioGroup.Item
                                    className="sr-only"
                                    id={`runtime-policy-${policy}`}
                                    value={policy}
                                />
                                {label}
                            </label>
                        );
                    })}
                </RadioGroup.Root>
                {!globalScope && (
                    <div className="flex flex-wrap items-center gap-2 text-xs">
                        <span
                            className={
                                inherited
                                    ? "bg-card-lv2/70 text-text-tertiary rounded-full px-2.5 py-0.5 font-medium"
                                    : "border-primary-light/35 bg-primary-light/12 text-primary-light rounded-full border px-2.5 py-0.5 font-medium"
                            }>
                            {inherited
                                ? "Inherited from Global"
                                : "Repository override"}
                        </span>
                        {!inherited && (
                            <Button
                                type="button"
                                size="xs"
                                variant="cancel"
                                onClick={() => setValue()}>
                                Use global policy
                            </Button>
                        )}
                    </div>
                )}
            </div>
            {value.policy === "risk" && (
                <div className="border-card-lv3/50 bg-background/45 divide-card-lv3/35 divide-y overflow-hidden rounded-xl border text-sm">
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                        <span className="text-text-secondary">Risk found</span>
                        <span className="text-text-primary inline-flex items-center gap-2 font-medium">
                            <span
                                aria-hidden
                                className="bg-success size-2 rounded-full"
                            />
                            Run automatically
                        </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                        <span className="text-text-secondary">
                            No risk found
                        </span>
                        <span className="text-text-secondary">
                            On request{" "}
                            <code className="border-card-lv3/50 bg-card-lv2 text-text-secondary ml-1 rounded-md border px-1.5 py-0.5 font-mono text-xs">
                                @kody runtime
                            </code>
                        </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5">
                        <Label
                            htmlFor="runtime-preview-fallback"
                            className="text-text-secondary font-normal">
                            Assessment unavailable or off
                        </Label>
                        <Select
                            value={value.fallback}
                            onValueChange={(fallback) =>
                                setValue({
                                    ...value,
                                    fallback:
                                        fallback as RuntimePolicyDraft["fallback"],
                                })
                            }>
                            <SelectTrigger
                                id="runtime-preview-fallback"
                                aria-label="Assessment unavailable or off"
                                size="sm"
                                className="min-h-8 w-40 rounded-lg text-xs">
                                <SelectValue>
                                    {policies[value.fallback]}
                                </SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                                <SelectItem value="manual">
                                    On request
                                </SelectItem>
                                <SelectItem value="off">Off</SelectItem>
                            </SelectContent>
                        </Select>
                    </div>
                </div>
            )}
        </div>
    );
}
