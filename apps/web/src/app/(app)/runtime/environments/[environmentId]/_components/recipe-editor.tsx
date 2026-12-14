"use client";

import { useState } from "react";
import { RuntimeSection } from "@components/runtime/section";
import { Button } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import type { RuntimeEnvironment } from "@services/runtime/contracts";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { useUpdateEnvironmentRecipe } from "@services/runtime/queries";
import { ExternalLinkIcon, SaveIcon } from "lucide-react";

const RECIPE_DOCS_URL = "https://docs.kodus.io/how_to_use/en/runtime/recipes";

const RECIPE_PLACEHOLDER = `version: 1
services:
  app:
    start: npm run dev
    port: 3000
    health: /health`;

export const EnvironmentRecipeEditor = ({
    env,
    canEdit,
}: {
    env: RuntimeEnvironment;
    canEdit: boolean;
}) => {
    const followsBranch = env.recipe?.followDefaultBranch === true;
    const savedContent =
        env.recipe?.content ?? env.setup?.recipe?.content ?? "";
    const [draft, setDraft] = useState(savedContent);
    const update = useUpdateEnvironmentRecipe();

    const dirty = draft !== savedContent;
    const canSave =
        canEdit && !followsBranch && draft.trim().length > 0 && dirty;

    const sourceLabel = env.recipe?.contentUnavailable
        ? "Recipe unavailable until setup reads .kodus/workspace.yaml from the default branch"
        : followsBranch
          ? "Last setup · edit .kodus/workspace.yaml on the default branch"
          : env.recipe
            ? "Stored in Kodus"
            : env.setup?.recipe?.origin === "authored" ||
                env.setup?.recipe?.origin === "inferred"
              ? "Saved from last setup · edit and save to customize"
              : "No recipe saved yet. Paste your recipe YAML below or submit it with Kodus CLI.";

    const save = () => {
        if (!canSave || update.isPending) return;
        update.mutate(
            {
                environmentId: env.environmentId,
                content: draft,
                rebuild: true,
            },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        title: "Recipe saved",
                        description:
                            "Kody is rebuilding the environment with the updated recipe.",
                    }),
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Couldn't save the recipe",
                        description: runtimeErrorMessage(error, {
                            fallback: "Check the YAML syntax and try again.",
                            403: "You don't have permission to edit this environment's recipe.",
                        }),
                    }),
            },
        );
    };

    return (
        <RuntimeSection
            id="recipe"
            title="Recipe"
            description={
                followsBranch
                    ? "Each setup reads the YAML from the default branch and uses the build files saved in Kodus."
                    : "Stored directly in Kodus. Defines how this environment builds, starts services, and checks health."
            }
            aside={
                canEdit && !followsBranch ? (
                    <Button
                        type="button"
                        size="md"
                        variant="primary"
                        disabled={!canSave}
                        loading={update.isPending}
                        leftIcon={<SaveIcon />}
                        onClick={save}>
                        Save &amp; rebuild
                    </Button>
                ) : undefined
            }>
            <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-text-tertiary text-xs">{sourceLabel}</p>
                <a
                    href={RECIPE_DOCS_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary-light inline-flex items-center gap-1 text-xs font-medium underline-offset-2 hover:underline">
                    How recipes work
                    <ExternalLinkIcon className="size-3" aria-hidden />
                </a>
            </div>
            <textarea
                aria-label="Environment recipe YAML"
                value={followsBranch ? savedContent : draft}
                onChange={(e) => setDraft(e.target.value)}
                disabled={!canEdit || followsBranch || update.isPending}
                placeholder={
                    env.recipe?.contentUnavailable
                        ? undefined
                        : RECIPE_PLACEHOLDER
                }
                rows={12}
                spellCheck={false}
                className="border-card-lv3 bg-card-lv1 text-text-primary placeholder:text-text-placeholder focus:ring-ring w-full rounded-lg border p-3.5 font-mono text-xs leading-relaxed focus:ring-2 focus:outline-none disabled:opacity-60"
            />
            {update.isError && (
                <p role="alert" className="text-danger text-sm">
                    {runtimeErrorMessage(update.error, {
                        fallback: "Invalid recipe YAML.",
                    })}
                </p>
            )}
            {!canEdit && (
                <p className="text-text-tertiary text-xs">
                    Only users with environment edit permissions can modify the
                    recipe.
                </p>
            )}
        </RuntimeSection>
    );
};
