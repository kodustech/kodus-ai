"use client";

import { Button } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import { usePermissionOnEvery } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import type { RuntimeEnvironment } from "@services/runtime/contracts";
import { repositoryIdsOfEnvironment } from "@services/runtime/model/environment-repositories";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { useRetryEnvironmentTemplate } from "@services/runtime/queries";
import { RotateCcwIcon } from "lucide-react";

/**
 * The environment's template stopped rebuilding by itself after failing again and again (retries_stopped): says why in plain
 * words and lets an admin try again. The button is gone once the Runtime releases the template (the next read has no
 * `templateRetry`). A template whose last build failed with none ready (`failed`) is said too, without the button: the setup
 * looks done, yet every Run builds both sides from scratch until Kody builds the template on its own.
 */
export const TemplateRetryNotice = ({
    env,
}: {
    env: Pick<RuntimeEnvironment, "environmentId" | "repositoryId"> &
        Partial<Pick<RuntimeEnvironment, "repositories" | "templateRetry">>;
}) => {
    const retry = useRetryEnvironmentTemplate();
    const canEdit = usePermissionOnEvery(
        Action.Update,
        ResourceType.CodeReviewSettings,
        repositoryIdsOfEnvironment(env as RuntimeEnvironment),
    );
    const stopped = env.templateRetry;
    if (!stopped) return null;
    if (stopped.state === "failed") {
        return (
            <div
                role="status"
                data-testid="template-failed-notice"
                className="text-warning text-sm">
                <p>
                    This environment&apos;s template failed to build
                    {stopped.reason ? ` (${stopped.reason})` : ""}. Pull request
                    Runs boot cold, building both sides from scratch, until
                    Kody builds it again on its own.
                </p>
            </div>
        );
    }
    return (
        <div
            role="status"
            data-testid="template-retry-notice"
            className="text-warning flex flex-wrap items-center gap-3 text-sm">
            <p className="min-w-0 flex-1">
                Kody stopped rebuilding this environment&apos;s template after
                it failed {stopped.failures} times in a row
                {stopped.reason ? ` (${stopped.reason})` : ""}. Pull request
                Runs start without it until it is built again.
            </p>
            {canEdit && (
                <Button
                    size="sm"
                    variant="secondary"
                    leftIcon={<RotateCcwIcon />}
                    loading={retry.isPending}
                    disabled={retry.isPending}
                    onClick={() =>
                        retry.mutate(env.environmentId, {
                            onError: (error) =>
                                toast({
                                    variant: "danger",
                                    title: "Couldn't try the template again",
                                    description: runtimeErrorMessage(error, {
                                        fallback: "Try again in a moment.",
                                    }),
                                }),
                        })
                    }>
                    Try again
                </Button>
            )}
        </div>
    );
};
