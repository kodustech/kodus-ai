"use client";

import { useEffect, useState } from "react";
import { Label } from "@components/ui/label";
import { Link } from "@components/ui/link";
import { Switch } from "@components/ui/switch";
import { toast } from "@components/ui/toaster/use-toast";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import {
    useEnvironmentSuite,
    useRuntimeEnvironments,
    useUpdateEnvironmentSettings,
} from "@services/runtime/queries";
import { ArrowUpRight } from "lucide-react";

function EnvironmentFlowsSwitches({
    environmentId,
    environmentName,
    canManage,
}: {
    environmentId: string;
    environmentName?: string;
    canManage: boolean;
}) {
    const suiteQuery = useEnvironmentSuite(environmentId);
    const suite = suiteQuery.data;
    const update = useUpdateEnvironmentSettings();

    const [ciOn, setCiOn] = useState(suite?.ci.enabled ?? false);
    const [selectionOn, setSelectionOn] = useState(
        suite?.selection.enabled ?? true,
    );

    useEffect(() => {
        if (!suite) return;
        setCiOn(suite.ci.enabled);
        setSelectionOn(suite.selection.enabled);
    }, [suite]);

    if (!suite?.recipe) return null;

    const savePatch = (
        patch: { suiteSelection?: boolean; suiteCi?: boolean },
        rollback: () => void,
    ) => {
        update.mutate(
            { environmentId, ...patch },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        title: "Flows routing saved",
                        description: "Applies to the next pull request event.",
                    }),
                onError: (error) => {
                    rollback();
                    toast({
                        variant: "danger",
                        title: "Couldn't save Flows routing",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                            403: "Only the owner of the organization can change it.",
                        }),
                    });
                },
            },
        );
    };

    const toggleCi = (next: boolean) => {
        if (!canManage || update.isPending || next === ciOn) return;
        const prev = ciOn;
        setCiOn(next);
        savePatch({ suiteCi: next }, () => setCiOn(prev));
    };

    const toggleSelection = (next: boolean) => {
        if (!canManage || update.isPending || next === selectionOn) return;
        const prev = selectionOn;
        setSelectionOn(next);
        savePatch({ suiteSelection: next }, () => setSelectionOn(prev));
    };

    return (
        <div className="border-card-lv3/45 mt-5 flex flex-col gap-4 border-t pt-5">
            <div className="flex items-center justify-between gap-3">
                <div className="flex flex-col gap-0.5">
                    <span className="text-text-primary text-sm font-semibold">
                        Flows (E2E suite)
                        {environmentName ? ` · ${environmentName}` : ""}
                    </span>
                    <span className="text-text-secondary text-xs">
                        {suite.recipe.runner} ·{" "}
                        {ciOn
                            ? selectionOn
                                ? "Runs affected specs on every push"
                                : "Runs full suite on every push"
                            : "Runs only inside Proof runs"}
                    </span>
                </div>
                <Link
                    href={`/runtime/flows?env=${encodeURIComponent(environmentId)}`}
                    noHoverUnderline
                    className="border-card-lv3/50 bg-card-lv2/70 text-text-secondary hover:bg-card-lv2 hover:text-text-primary inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors">
                    Flows
                    <ArrowUpRight className="size-3.5" />
                </Link>
            </div>

            <div className="flex flex-col gap-3.5">
                <div className="flex items-start justify-between gap-4">
                    <div className="flex flex-col gap-0.5">
                        <Label
                            htmlFor="routing-suite-ci"
                            className="text-sm font-medium">
                            Run on every push, as a CI check
                        </Label>
                        <p className="text-text-secondary max-w-xl text-xs">
                            Publish Flow results as a GitHub check on every PR
                            push. When off, Flows run only inside a Proof run.
                        </p>
                    </div>
                    <Switch
                        id="routing-suite-ci"
                        size="sm"
                        checked={ciOn}
                        onCheckedChange={toggleCi}
                        disabled={!canManage || update.isPending}
                    />
                </div>
                <div className="flex items-start justify-between gap-4">
                    <div className="flex flex-col gap-0.5">
                        <Label
                            htmlFor="routing-suite-selection"
                            className="text-sm font-medium">
                            Run only affected specs
                        </Label>
                        <p className="text-text-secondary max-w-xl text-xs">
                            Use main coverage to run only specs reached by the
                            PR diff. Turn off to run the full suite.
                        </p>
                    </div>
                    <Switch
                        id="routing-suite-selection"
                        size="sm"
                        checked={selectionOn}
                        onCheckedChange={toggleSelection}
                        disabled={!canManage || update.isPending}
                    />
                </div>
            </div>
        </div>
    );
}

export function RepositoryFlowsRouting({
    repositoryId,
}: {
    repositoryId: string | null;
}) {
    const canManage = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const environments = useRuntimeEnvironments(true);
    if (!environments.data?.length) return null;

    const matching = repositoryId
        ? environments.data.filter(
              (e) =>
                  e.repositoryId === repositoryId ||
                  e.repositories?.some((r) => r.repositoryId === repositoryId),
          )
        : environments.data;

    if (matching.length === 0) return null;

    return (
        <>
            {matching.map((env) => (
                <EnvironmentFlowsSwitches
                    key={env.environmentId}
                    environmentId={env.environmentId}
                    environmentName={
                        !repositoryId
                            ? env.name || env.repositoryName
                            : undefined
                    }
                    canManage={canManage}
                />
            ))}
        </>
    );
}
