"use client";

import { useEffect } from "react";
import NextLink from "next/link";
import { ProofHeader } from "@components/runtime/proof-header";
import {
    RuntimeEmptyState,
    RuntimeErrorState,
} from "@components/runtime/empty-state";
import { RuntimeSection } from "@components/runtime/section";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { useRuntimeEnvironments } from "@services/runtime/queries";
import { useQueryState } from "nuqs";
import { ProofFlows } from "../environments/[environmentId]/_components/proof-flows";

export const ProofFlowsPage = () => {
    const environments = useRuntimeEnvironments();
    const canManage = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const [selectedEnv, setSelectedEnv] = useQueryState("env");

    const envList = environments.data ?? [];
    const activeEnv =
        envList.find((e) => e.environmentId === selectedEnv) ?? envList[0];

    useEffect(() => {
        if (!selectedEnv && activeEnv) {
            void setSelectedEnv(activeEnv.environmentId);
        }
    }, [selectedEnv, activeEnv, setSelectedEnv]);

    return (
        <Page.Root>
            <ProofHeader />
            <Page.Content>
                {environments.isPending ? (
                    <div className="flex flex-col gap-4">
                        <Skeleton className="h-10 w-64 rounded-xl" />
                        <Skeleton className="h-48 w-full rounded-xl" />
                    </div>
                ) : environments.isError ? (
                    <RuntimeErrorState
                        title="Could not load Proof Flows"
                        onRetry={() => void environments.refetch()}
                    />
                ) : envList.length === 0 ? (
                    <RuntimeEmptyState title="No environment yet">
                        Proof Flows run inside a shared execution environment.
                        Set one up in{" "}
                        <NextLink
                            href="/runtime/environments"
                            className="text-primary-light underline-offset-2 hover:underline">
                            Environments
                        </NextLink>{" "}
                        first.
                    </RuntimeEmptyState>
                ) : (
                    <>
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <label className="flex items-center gap-2 text-sm">
                                <span className="text-text-secondary">
                                    Environment
                                </span>
                                <select
                                    aria-label="Environment"
                                    value={activeEnv?.environmentId ?? ""}
                                    onChange={(e) =>
                                        void setSelectedEnv(e.target.value)
                                    }
                                    className="bg-card-lv2 text-text-primary ring-card-lv3 rounded-xl px-3 py-2 text-sm ring-1">
                                    {envList.map((env) => (
                                        <option
                                            key={env.environmentId}
                                            value={env.environmentId}>
                                            {env.name || env.environmentId}
                                        </option>
                                    ))}
                                </select>
                            </label>
                            <p className="text-text-tertiary text-xs">
                                Standard Cypress and Playwright specs stay in
                                your repository; Proof tracks journeys,
                                quarantine and main recovery.
                            </p>
                        </div>

                        {activeEnv && (
                            <RuntimeSection
                                id="proof-flows"
                                title={activeEnv.name || "Proof Flows"}
                                description="Group repository E2E specs into business journeys and manage spec quarantine.">
                                <ProofFlows
                                    id={activeEnv.environmentId}
                                    manage={canManage}
                                />
                            </RuntimeSection>
                        )}
                    </>
                )}
            </Page.Content>
        </Page.Root>
    );
};
