"use client";

import { Link } from "@components/ui/link";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { runtimeModeLabel } from "@services/runtime/labels";
import {
    environmentName,
    environmentRepositoriesOf,
} from "@services/runtime/model/environment-repositories";
import { modeOf } from "@services/runtime/model/rules";
import {
    useRuntimeEnvironments,
    useRuntimeSettings,
} from "@services/runtime/queries";
import { ArrowUpRight } from "lucide-react";
import {
    useCodeReviewConfig,
    useFeatureFlags,
} from "src/app/(app)/settings/_components/context";
import { useCodeReviewRouteParams } from "src/app/(app)/settings/_hooks";
import { isReleasedTo } from "src/core/config/feature-flags";

import {
    modeLabel,
    useReviewRouting,
} from "../../routing/_components/use-review-routing";

type ProofPolicyMode = "off" | "manual" | "risk" | "automatic";

function proofPolicyLabel(mode: ProofPolicyMode): string {
    switch (mode) {
        case "off":
            return "Off";
        case "manual":
            return "On request";
        case "risk":
            return "When risk is found";
        case "automatic":
            return "All eligible PRs";
    }
}

function RepositoryRuntimeStatus({
    repositoryId,
    enabled,
    policyMode,
}: {
    repositoryId: string;
    enabled?: boolean;
    policyMode?: ProofPolicyMode;
}) {
    const settings = useRuntimeSettings();
    const environments = useRuntimeEnvironments();
    if (policyMode === "off" || (policyMode === undefined && enabled === false))
        return <>Off</>;
    if (settings.isLoading || environments.isLoading) return <>Loading…</>;
    if (
        settings.isError ||
        environments.isError ||
        !settings.data ||
        !environments.data
    ) {
        return <>Status unavailable</>;
    }
    const repositories = settings.data.repositories;
    const destinations = environments.data.filter(
        (env) =>
            env.managed &&
            environmentRepositoriesOf(env).some(
                (repo) => repo.repositoryId === repositoryId && repo.triggers,
            ),
    );
    if (!destinations.length) {
        const label = policyMode
            ? proofPolicyLabel(policyMode)
            : enabled === true
              ? "On"
              : "Off";
        return (
            <>
                {label}{" "}
                <span className="text-text-secondary ml-3 font-normal">
                    No environments enabled
                </span>
            </>
        );
    }
    return (
        <ul className="flex flex-col gap-1">
            {destinations.map((env) => {
                const mode = modeOf(
                    repositories.find(
                        (repo) => repo.repositoryId === env.repositoryId,
                    ),
                );
                const label = policyMode
                    ? proofPolicyLabel(policyMode)
                    : runtimeModeLabel(
                          enabled === true && mode === "off"
                              ? "on_request"
                              : mode,
                      );
                return (
                    <li key={env.environmentId}>
                        {label}{" "}
                        <span className="text-text-secondary ml-3 font-normal">
                            {environmentName(env)}
                        </span>
                    </li>
                );
            })}
        </ul>
    );
}

export function ReviewRoutingSummary() {
    const { repositoryId, directoryId } = useCodeReviewRouteParams();
    const routing = useReviewRouting();
    const config = useCodeReviewConfig();
    const enabled = config?.runtimeEnabled?.value;
    const policyMode = config?.runtimePolicy?.mode?.value as
        | ProofPolicyMode
        | undefined;
    const runtimeReleased = isReleasedTo("kodyRuntime", useFeatureFlags());
    const canReadRuntime = usePermission(
        Action.Read,
        ResourceType.CodeReviewSettings,
        repositoryId,
    );
    const rows = routing.active
        ? [
              {
                  label: "No risk found",
                  mode: routing.effectiveMode(routing.noRisk),
              },
              {
                  label: "Risk found",
                  mode: routing.effectiveMode(routing.riskFound),
              },
          ]
        : [{ label: "All PRs", mode: routing.defaultMode }];
    const href = `/settings/code-review/${encodeURIComponent(repositoryId)}/routing${directoryId ? `?directoryId=${encodeURIComponent(directoryId)}` : ""}`;
    return (
        <div className="px-5 py-5 sm:px-6">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-4">
                <h2 className="text-text-primary text-base font-semibold">
                    Review mode
                </h2>
                <Link
                    href={href}
                    className="text-text-secondary inline-flex items-center gap-1 text-sm">
                    Configure routing <ArrowUpRight className="size-3.5" />
                </Link>
            </div>
            <dl className="divide-card-lv3 divide-y text-sm">
                {rows.map((row) => (
                    <div
                        key={row.label}
                        className="grid grid-cols-1 gap-2 py-3 sm:grid-cols-[12rem_minmax(0,1fr)] sm:items-center">
                        <dt className="text-text-secondary">{row.label}</dt>
                        <dd className="text-text-primary min-w-0 font-medium break-words">
                            {modeLabel(row.mode)}{" "}
                            <span className="text-text-secondary ml-3 font-normal">
                                {routing.modelFor(row.mode)}
                            </span>
                        </dd>
                    </div>
                ))}
                {runtimeReleased && canReadRuntime && !directoryId && (
                    <div className="grid grid-cols-1 gap-2 py-3 sm:grid-cols-[12rem_minmax(0,1fr)] sm:items-start">
                        <dt className="text-text-secondary">Proof</dt>
                        <dd className="text-text-primary min-w-0 font-medium break-words">
                            {repositoryId === "global" ? (
                                policyMode ? (
                                    proofPolicyLabel(policyMode)
                                ) : enabled === undefined ? (
                                    "Use environment policy"
                                ) : enabled ? (
                                    "On request"
                                ) : (
                                    "Off"
                                )
                            ) : (
                                <RepositoryRuntimeStatus
                                    repositoryId={repositoryId}
                                    enabled={enabled}
                                    policyMode={policyMode}
                                />
                            )}
                        </dd>
                    </div>
                )}
            </dl>
        </div>
    );
}
