"use client";

import { useState } from "react";
import { RuntimeSection } from "@components/runtime/section";
import { Button } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import type { RuntimeEnvironment } from "@services/runtime/contracts";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { useUpdateEnvironmentRecipe } from "@services/runtime/queries";
import { CloudIcon, GitBranchIcon, SaveIcon } from "lucide-react";
import { useForm } from "react-hook-form";

const field =
    "bg-card-lv2 border-card-lv3 focus:ring-ring w-full rounded-lg border px-3 py-2 text-sm focus:ring-2 focus:outline-none disabled:opacity-70";
const defaultPath = ".kodus/workspace.yaml";
type Props = {
    env: RuntimeEnvironment;
    canEdit: boolean;
    canManage?: boolean;
    connected?: ReadonlyArray<{
        repositoryId: string;
        repositoryName?: string;
    }>;
};

export const EnvironmentRecipeEditor = (props: Props) => {
    const { env } = props;
    const source = env.recipe?.gitSource;
    const tracked = !!source || !!env.recipe?.followDefaultBranch;
    return (
        <RecipeForm
            {...props}
            key={JSON.stringify([
                env.environmentId,
                tracked,
                env.recipe?.updatedAt,
                source,
                tracked && env.setup?.recipe?.digest,
            ])}
            tracked={tracked}
        />
    );
};

function RecipeForm({
    env,
    canEdit,
    canManage,
    connected,
    tracked,
}: Props & { tracked: boolean }) {
    const source = env.recipe?.gitSource;
    const saved = env.recipe?.content ?? env.setup?.recipe?.content ?? "";
    const [git, setGit] = useState(tracked);
    const [preview, setPreview] = useState<{ key: string; content: string }>();
    const update = useUpdateEnvironmentRecipe();
    const { register, watch } = useForm({
        defaultValues: {
            content: saved,
            repositoryId: source?.repositoryId ?? env.repositoryId,
            branch: source?.branch ?? "",
            path: source?.path ?? defaultPath,
            trackFiles: !!source?.buildFiles,
            paths: (
                source?.buildFiles ??
                env.recipe?.files?.map((f) => f.path) ??
                []
            ).join("\n"),
        },
    });
    const values = watch();
    const repos = new Map<string, string>();
    repos.set(env.repositoryId, env.repositoryName ?? env.repositoryId);
    for (const r of env.repositories ?? [])
        repos.set(r.repositoryId, r.fullName || r.repositoryName);
    for (const r of connected ?? [])
        repos.set(r.repositoryId, r.repositoryName ?? r.repositoryId);
    if (source) repos.set(source.repositoryId, source.repositoryName);
    const paths = values.paths
        .split("\n")
        .map((s) => s.trim())
        .filter(Boolean);
    const gitSource = {
        repositoryId: values.repositoryId,
        path: values.path.trim(),
        ...(values.branch.trim() ? { branch: values.branch.trim() } : {}),
        ...(values.trackFiles ? { buildFiles: paths } : {}),
    };
    const payload = git
        ? { gitSource }
        : {
              content: values.content,
              ...(source?.buildFiles ? { files: env.recipe?.files ?? [] } : {}),
              ...(tracked ? { followDefaultBranch: false } : {}),
          };
    const key = JSON.stringify(payload);
    const checked = preview?.key === key ? preview : undefined;
    const editable = canEdit && (!(git || tracked) || !!canManage);
    const valid = git
        ? !!gitSource.repositoryId &&
          !!gitSource.path &&
          (!values.trackFiles || paths.length > 0)
        : !!values.content.trim();
    const dirty = git || tracked || values.content !== saved;
    const disabled = !editable || !valid || update.isPending;
    const submit = (validateOnly: boolean) => {
        if (disabled) return;
        setPreview(undefined);
        update.mutate(
            {
                environmentId: env.environmentId,
                ...payload,
                validateOnly,
                rebuild: !validateOnly,
            },
            {
                onSuccess: (result) => {
                    if (validateOnly) {
                        setPreview({ key, content: result.recipe.content });
                        return;
                    }
                    toast({
                        variant: "success",
                        title: "Configuration saved",
                        description: "Kody is rebuilding this environment.",
                    });
                },
            },
        );
    };

    return (
        <RuntimeSection
            id="recipe"
            title="Configuration source"
            description="Define how the environment builds and starts. The same configuration applies to all its repositories. Test suites are optional.">
            {canEdit && canManage ? (
                <fieldset
                    disabled={update.isPending}
                    className="grid gap-3 sm:grid-cols-2">
                    <legend className="sr-only">Configuration source</legend>
                    {([false, true] as const).map((isGit) => {
                        const Icon = isGit ? GitBranchIcon : CloudIcon;
                        return (
                            <label
                                key={String(isGit)}
                                className={`flex cursor-pointer items-start gap-3 rounded-xl border p-4 ${git === isGit ? "border-primary-light bg-card-lv2" : "border-card-lv3"}`}>
                                <input
                                    type="radio"
                                    name="configuration-source"
                                    aria-label={isGit ? "Git" : "Cloud"}
                                    checked={git === isGit}
                                    onChange={() => {
                                        setGit(isGit);
                                        setPreview(undefined);
                                        update.reset?.();
                                    }}
                                />
                                <span className="grid gap-1">
                                    <span className="flex items-center gap-2 font-medium">
                                        <Icon size={16} />
                                        {isGit ? "Git" : "Cloud"}
                                    </span>
                                    <span className="text-text-secondary text-xs">
                                        {isGit
                                            ? "Read a versioned YAML file at each setup."
                                            : "Edit and save the YAML in Kodus."}
                                    </span>
                                </span>
                            </label>
                        );
                    })}
                </fieldset>
            ) : (
                <p className="text-text-secondary text-sm">
                    {git ? "Managed in Git" : "Managed in Kodus Cloud"}
                </p>
            )}

            {git && (
                <fieldset
                    disabled={!editable || update.isPending}
                    className="grid gap-4 sm:grid-cols-2">
                    <label className="grid gap-1 text-sm">
                        Configuration repository
                        <select {...register("repositoryId")} className={field}>
                            {Array.from(repos, ([id, name]) => (
                                <option key={id} value={id}>
                                    {name}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="grid gap-1 text-sm">
                        Branch
                        <input
                            {...register("branch")}
                            className={field}
                            placeholder="Repository default branch"
                        />
                    </label>
                    <label className="grid gap-1 text-sm sm:col-span-2">
                        YAML path
                        <input
                            {...register("path")}
                            className={field}
                            placeholder={defaultPath}
                        />
                    </label>
                    <div className="grid gap-2 sm:col-span-2">
                        <label className="flex items-center gap-2 text-sm">
                            <input
                                type="checkbox"
                                {...register("trackFiles")}
                            />
                            Read build files from the same Git commit
                        </label>
                        {values.trackFiles ? (
                            <label className="grid gap-1 text-sm">
                                Build file paths
                                <textarea
                                    {...register("paths")}
                                    className={field}
                                    placeholder={
                                        ".kodus/compose.yaml\n.kodus/Dockerfile"
                                    }
                                    rows={3}
                                />
                                <span className="text-text-tertiary text-xs">
                                    Up to four files directly under .kodus/, one
                                    per line. These replace the saved build
                                    files.
                                </span>
                            </label>
                        ) : (
                            <p className="text-text-tertiary text-xs">
                                Keep the build files saved in Kodus.
                            </p>
                        )}
                    </div>
                    <p className="text-text-secondary text-xs sm:col-span-2">
                        Choose a trusted branch. Its maintainers can change
                        commands for this environment. Selecting a repository
                        here does not add it to the running workspace.
                    </p>
                </fieldset>
            )}
            {tracked && !git && (
                <p className="text-text-secondary text-sm">
                    Saving will stop Git sync. Review the YAML and build files
                    before switching to Cloud.
                </p>
            )}
            {(!git || checked || tracked) && (
                <div className="grid gap-2">
                    <p className="text-text-tertiary text-xs">
                        {!git
                            ? "Environment YAML"
                            : checked
                              ? "Validated Git configuration"
                              : env.recipe?.contentUnavailable
                                ? "Recipe unavailable until setup reads the configured file"
                                : source
                                  ? "Last setup · read only"
                                  : "Last setup · edit .kodus/workspace.yaml on the default branch"}
                    </p>
                    {git ? (
                        <textarea
                            aria-label="Environment recipe YAML"
                            className={field + " font-mono"}
                            disabled
                            readOnly
                            rows={10}
                            value={checked?.content ?? saved}
                        />
                    ) : (
                        <textarea
                            aria-label="Environment recipe YAML"
                            {...register("content")}
                            className={field + " font-mono"}
                            disabled={!editable || update.isPending}
                            rows={12}
                            placeholder="Paste your workspace YAML here"
                        />
                    )}
                </div>
            )}
            {(!git || !values.trackFiles) && !!env.recipe?.files?.length && (
                <p className="text-text-tertiary text-xs">
                    Saved build files ·{" "}
                    {env.recipe.files.map((f) => f.path).join(", ")}
                </p>
            )}
            {checked && (
                <p role="status" className="text-sm">
                    Configuration validated. No changes have been saved.
                </p>
            )}
            {update.isError && (
                <p role="alert" className="text-danger text-sm">
                    {runtimeErrorMessage(update.error, {
                        fallback: "Check the source and YAML, then try again.",
                        403: "You don't have permission to change this configuration.",
                    })}
                </p>
            )}
            <div className="flex flex-wrap items-center gap-3">
                <a
                    href="https://docs.kodus.io/how_to_use/en/runtime/recipes"
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-primary-light mr-auto text-xs hover:underline">
                    How recipes work
                </a>
                {editable && (
                    <>
                        <Button
                            type="button"
                            size="md"
                            variant="secondary"
                            disabled={disabled}
                            onClick={() => submit(true)}>
                            Validate
                        </Button>
                        <Button
                            type="button"
                            size="md"
                            variant="primary"
                            disabled={disabled || !dirty}
                            loading={update.isPending}
                            leftIcon={<SaveIcon />}
                            onClick={() => submit(false)}>
                            Save &amp; rebuild
                        </Button>
                    </>
                )}
            </div>
        </RuntimeSection>
    );
}
