"use client";

import { useEffect, useMemo, useState } from "react";
import NextLink from "next/link";
import {
    RuntimeEmptyState,
    RuntimeErrorState,
} from "@components/runtime/empty-state";
import { ProofHeader } from "@components/runtime/proof-header";
import { Button } from "@components/ui/button";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { useRuntimeEnvironments } from "@services/runtime/queries";
import { PlusIcon } from "lucide-react";
import { useQueryState } from "nuqs";
import {
    ProofFlows,
    type ProofFlowRepoOption,
} from "../environments/[environmentId]/_components/proof-flows";

export const ProofFlowsPage = () => {
    const environments = useRuntimeEnvironments();
    const canManage = usePermission(
        Action.Manage,
        ResourceType.RuntimeEnvironment,
    );
    const [selectedEnv, setSelectedEnv] = useQueryState("env");
    const [createOpen, setCreateOpen] = useState(false);

    const envList = environments.data ?? [];
    const activeEnv =
        envList.find((e) => e.environmentId === selectedEnv) ?? envList[0];

    useEffect(() => {
        if (!selectedEnv && activeEnv) {
            void setSelectedEnv(activeEnv.environmentId);
        }
    }, [selectedEnv, activeEnv, setSelectedEnv]);

    const repoOptions = useMemo<ProofFlowRepoOption[]>(() => {
        if (!activeEnv) return [];
        if (activeEnv.repositories && activeEnv.repositories.length > 0) {
            return activeEnv.repositories.map((r) => ({
                repositoryId: r.repositoryId,
                label: r.fullName || r.repositoryName || r.alias,
            }));
        }
        return activeEnv.repositoryId
            ? [
                  {
                      repositoryId: activeEnv.repositoryId,
                      label: activeEnv.repositoryName || activeEnv.repositoryId,
                  },
              ]
            : [];
    }, [activeEnv]);

    return (
        <Page.Root>
            <ProofHeader
                actions={
                    canManage && activeEnv ? (
                        <Button
                            variant="primary"
                            size="md"
                            onClick={() => setCreateOpen(true)}>
                            <PlusIcon className="size-4" />
                            New flow
                        </Button>
                    ) : undefined
                }
            />
            <Page.Content>
                {environments.isPending ? (
                    <div className="flex flex-col gap-4">
                        <Skeleton className="h-10 w-64 rounded-xl" />
                        <div className="grid gap-3 sm:grid-cols-3">
                            <Skeleton className="h-20 rounded-xl" />
                            <Skeleton className="h-20 rounded-xl" />
                            <Skeleton className="h-20 rounded-xl" />
                        </div>
                        <Skeleton className="h-56 w-full rounded-xl" />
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
                            <div className="flex flex-wrap items-center gap-3">
                                <label className="flex items-center gap-2 text-sm">
                                    <span className="text-text-secondary text-xs font-medium">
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
                                {activeEnv?.repositoryName && (
                                    <span className="bg-card-lv2 text-text-secondary rounded-lg px-2.5 py-1 font-mono text-xs">
                                        {activeEnv.repositoryName}
                                    </span>
                                )}
                            </div>
                            <p className="text-text-tertiary text-xs">
                                Native Cypress &amp; Playwright specs stay in
                                Git · zero lock-in
                            </p>
                        </div>

                        {activeEnv && (
                            <ProofFlows
                                id={activeEnv.environmentId}
                                manage={canManage}
                                repos={repoOptions}
                                createOpen={createOpen}
                                onCreateOpenChange={setCreateOpen}
                            />
                        )}
                    </>
                )}
            </Page.Content>
        </Page.Root>
    );
};
