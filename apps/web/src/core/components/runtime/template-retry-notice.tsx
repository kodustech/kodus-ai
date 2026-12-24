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

/** The start of a stopped build's reason when the product refused its setup before any boot (fleet SETUP_REFUSED_FAILURE). */
const SETUP_REFUSED = "setup_refused:";

/**
 * A failed image bake after a ready setup (fleet isPlatformBakeFailure, template-store.ts): `image_bake_failed:<reason>`, or a
 * row from before that word, `bake_failed:<the cell's reason>`. Kodus's side: Kody builds it again by itself.
 */
const PLATFORM_BAKE =
    /^(retries_stopped:[0-9]+:)?(image_bake_failed|bake_failed:(error|timeout|cleanup_pending)(:|@|$))/;

/** The sentence for a template Kodus could not bake: nothing for the user to change. */
const PLATFORM_BAKE_WORDS =
    "The problem is on Kodus's side, not in your setup: Kody tries again by itself and the team is alerted. Pull request Runs wait for it: run them again once it is ready.";

/** What to change for a refused setup, by its blocker signature; a signature not listed gets the generic sentence. */
const REFUSED_FIX: Record<string, string> = {
    "setup:token_unavailable":
        "Check that the repository is still connected to Kodus, then try again.",
    "setup:no_ref":
        "Check that the repository has a default branch Kodus can read, then try again.",
    "setup:recipe_unreadable":
        "Fix the environment's recipe on the default branch, then try again.",
    "setup:recipe_invalid":
        "Fix the environment's recipe on the default branch, then try again.",
};

/** A refused setup's reason (`setup_refused:<signature>: <message>`) as its message and what to change; null for any other reason. */
export function refusedSetupOf(
    reason: string,
): { message: string; fix: string } | null {
    if (!reason.startsWith(SETUP_REFUSED)) return null;
    const rest = reason.slice(SETUP_REFUSED.length);
    const at = rest.indexOf(": ");
    const signature = at === -1 ? rest : rest.slice(0, at);
    const message = at === -1 ? "" : rest.slice(at + 2).trim();
    return {
        message,
        fix: Object.hasOwn(REFUSED_FIX, signature) ? REFUSED_FIX[signature] : "Fix that, then try again.",
    };
}

/**
 * The environment's template stopped rebuilding by itself after failing again and again (retries_stopped): says why in plain
 * words and lets an admin try again. The button is gone once the Runtime releases the template (the next read has no
 * `templateRetry`). A template whose last build failed with none ready (`failed`) is said too, without the button: the setup
 * looks done, yet a Run cannot start without it (the fleet ends its demand `template_failed`) until a new setup, or a new
 * revision of the cell base, builds it again.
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
    const platform = PLATFORM_BAKE.test(stopped.reason ?? "");
    if (stopped.state === "failed") {
        if (platform)
            return (
                <div
                    role="status"
                    data-testid="template-failed-notice"
                    className="text-warning text-sm">
                    <p>
                        Kodus could not prepare this environment&apos;s
                        template
                        {stopped.reason ? ` (${stopped.reason})` : ""}.{" "}
                        {PLATFORM_BAKE_WORDS}
                    </p>
                </div>
            );
        return (
            <div
                role="status"
                data-testid="template-failed-notice"
                className="text-warning text-sm">
                <p>
                    This environment&apos;s template failed to build
                    {stopped.reason ? ` (${stopped.reason})` : ""}. Pull request
                    Runs can&apos;t start without it: run the setup again. Kody
                    also builds it again by itself when Kodus updates the
                    machine image.
                </p>
            </div>
        );
    }
    // A setup the product refused (no download token, no recipe): no retry by Kody changes it, so the sentence names the change.
    const refused = refusedSetupOf(stopped.reason ?? "");
    return (
        <div
            role="status"
            data-testid="template-retry-notice"
            className="text-warning flex flex-wrap items-center gap-3 text-sm">
            {refused ? (
                <p className="min-w-0 flex-1">
                    Kody can&apos;t build this environment&apos;s template
                    {refused.message ? `: ${refused.message}` : "."} Pull
                    request Runs start without it. {refused.fix}
                </p>
            ) : platform ? (
                <p className="min-w-0 flex-1">
                    Kodus could not prepare this environment&apos;s template
                    after {stopped.failures} tries
                    {stopped.reason ? ` (${stopped.reason})` : ""}.{" "}
                    {PLATFORM_BAKE_WORDS}
                </p>
            ) : (
                <p className="min-w-0 flex-1">
                    Kody stopped rebuilding this environment&apos;s template
                    after it failed {stopped.failures} times in a row
                    {stopped.reason ? ` (${stopped.reason})` : ""}. Pull
                    request Runs start without it until it is built again.
                </p>
            )}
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
