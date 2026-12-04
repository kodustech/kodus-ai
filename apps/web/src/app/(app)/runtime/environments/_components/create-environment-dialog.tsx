"use client";

import { useState } from "react";
import NextLink from "next/link";
import { useRouter } from "next/navigation";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
    DialogTrigger,
} from "@components/ui/dialog";
import { Input } from "@components/ui/input";
import { Label } from "@components/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Switch } from "@components/ui/switch";
import { toast } from "@components/ui/toaster/use-toast";
import { shortRepositoryName } from "@services/runtime/format";
import { environmentHref } from "@services/runtime/model/environment";
import {
    aliasProblem,
    defaultRepositoryAlias,
} from "@services/runtime/model/environment-repositories";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { useCreateRuntimeEnvironment } from "@services/runtime/queries";
import { PlusIcon, Trash2Icon } from "lucide-react";

type ConnectedRepo = { repositoryId: string; repositoryName?: string };

type SelectedRepo = {
    repositoryId: string;
    repositoryName: string;
    alias: string;
    pairBranches: boolean;
};

const RECIPE_PLACEHOLDER = `version: 1
services:
  app:
    start: npm run dev
    port: 3000
    health: /health`;

export const CreateEnvironmentDialog = ({
    repositories,
    disabled,
}: {
    repositories: readonly ConnectedRepo[];
    disabled?: boolean;
}) => {
    const router = useRouter();
    const create = useCreateRuntimeEnvironment();
    const [open, setOpen] = useState(false);
    const [name, setName] = useState("");
    const [nameTouched, setNameTouched] = useState(false);
    const [selected, setSelected] = useState<SelectedRepo[]>([]);
    const [pickerKey, setPickerKey] = useState(0);
    const [recipeMode, setRecipeMode] = useState<"auto" | "manual">("auto");
    const [recipeContent, setRecipeContent] = useState("");

    const reset = () => {
        setName("");
        setNameTouched(false);
        setSelected([]);
        setPickerKey((k) => k + 1);
        setRecipeMode("auto");
        setRecipeContent("");
        create.reset();
    };

    const available = repositories
        .filter((r) => !selected.some((s) => s.repositoryId === r.repositoryId))
        .sort((a, b) =>
            (a.repositoryName ?? a.repositoryId).localeCompare(
                b.repositoryName ?? b.repositoryId,
            ),
        );

    const addRepo = (repositoryId: string) => {
        const repo = repositories.find((r) => r.repositoryId === repositoryId);
        if (!repo) return;
        const repoName = repo.repositoryName ?? repo.repositoryId;
        const baseAlias = defaultRepositoryAlias(repoName);
        let alias = baseAlias;
        let suffix = 2;
        while (selected.some((s) => s.alias === alias)) {
            alias = `${baseAlias}-${suffix++}`;
        }
        const next = [
            ...selected,
            {
                repositoryId: repo.repositoryId,
                repositoryName: repoName,
                alias,
                pairBranches: false,
            },
        ];
        setSelected(next);
        setPickerKey((k) => k + 1);
        if (!nameTouched && !name.trim()) {
            setName(shortRepositoryName(repoName) ?? repoName);
        }
    };

    const updateRepo = (
        repositoryId: string,
        patch: Partial<Pick<SelectedRepo, "alias" | "pairBranches">>,
    ) => {
        setSelected((prev) =>
            prev.map((r) =>
                r.repositoryId === repositoryId ? { ...r, ...patch } : r,
            ),
        );
    };

    const removeRepo = (repositoryId: string) => {
        setSelected((prev) =>
            prev.filter((r) => r.repositoryId !== repositoryId),
        );
    };

    const aliasErrors = new Map<string, string>();
    for (const item of selected) {
        const others = selected
            .filter((s) => s.repositoryId !== item.repositoryId)
            .map((s) => ({ alias: s.alias, name: s.repositoryName }));
        const err = aliasProblem(item.alias, others);
        if (err) aliasErrors.set(item.repositoryId, err);
    }

    const canSubmit =
        selected.length > 0 &&
        name.trim().length > 0 &&
        aliasErrors.size === 0 &&
        (recipeMode === "auto" || recipeContent.trim().length > 0) &&
        !create.isPending;

    const submit = () => {
        if (!canSubmit) return;
        create.mutate(
            {
                name: name.trim(),
                repositories: selected.map((r) => ({
                    repositoryId: r.repositoryId,
                    alias: r.alias.trim(),
                    pairBranches: r.pairBranches,
                })),
                ...(recipeMode === "manual" && recipeContent.trim()
                    ? { recipe: { content: recipeContent } }
                    : {}),
            },
            {
                onSuccess: (created) => {
                    toast({
                        variant: "success",
                        title: `Created ${name.trim()}`,
                        description: "Kody is setting up the environment now.",
                    });
                    setOpen(false);
                    reset();
                    if (created?.environmentId) {
                        router.push(environmentHref(created.environmentId));
                    }
                },
            },
        );
    };

    return (
        <Dialog
            open={open}
            onOpenChange={(next) => {
                setOpen(next);
                if (!next) reset();
            }}>
            <DialogTrigger asChild>
                <Button
                    type="button"
                    size="md"
                    variant="primary"
                    disabled={disabled || repositories.length === 0}
                    leftIcon={<PlusIcon />}>
                    New environment
                </Button>
            </DialogTrigger>
            <DialogContent className="max-w-xl">
                <DialogHeader>
                    <DialogTitle>New environment</DialogTitle>
                    <p className="text-text-secondary text-sm">
                        Group one or more repositories and store the setup
                        recipe directly in Kodus.
                    </p>
                </DialogHeader>

                <div className="flex flex-col gap-4">
                    <div className="flex flex-col gap-1.5">
                        <Label htmlFor="create-env-name">Name</Label>
                        <Input
                            id="create-env-name"
                            value={name}
                            onChange={(e) => {
                                setName(e.target.value);
                                setNameTouched(true);
                            }}
                            placeholder="e.g. checkout-stack"
                            maxLength={128}
                        />
                    </div>

                    <div className="flex flex-col gap-2">
                        <Label htmlFor="create-env-repo-picker">
                            Repositories
                        </Label>
                        <Select
                            key={pickerKey}
                            value=""
                            onValueChange={addRepo}
                            disabled={available.length === 0}>
                            <SelectTrigger id="create-env-repo-picker">
                                <SelectValue
                                    placeholder={
                                        available.length === 0
                                            ? "All connected repositories added"
                                            : "Add a connected repository"
                                    }
                                />
                            </SelectTrigger>
                            <SelectContent>
                                {available.map((repo) => (
                                    <SelectItem
                                        key={repo.repositoryId}
                                        value={repo.repositoryId}>
                                        {repo.repositoryName ??
                                            repo.repositoryId}
                                    </SelectItem>
                                ))}
                            </SelectContent>
                        </Select>
                        <p className="text-text-tertiary text-xs">
                            Not listed?{" "}
                            <NextLink
                                href="/settings/git/repositories"
                                className="text-primary-light hover:underline">
                                Connect it in Git settings.
                            </NextLink>
                        </p>

                        {selected.length > 0 && (
                            <div className="border-card-lv3/60 bg-card-lv1 flex flex-col divide-y divide-white/5 rounded-lg border">
                                {selected.map((repo) => {
                                    const err = aliasErrors.get(
                                        repo.repositoryId,
                                    );
                                    return (
                                        <div
                                            key={repo.repositoryId}
                                            className="flex flex-col gap-2 p-3">
                                            <div className="flex items-center justify-between gap-2">
                                                <span className="text-text-primary truncate text-sm font-medium">
                                                    {repo.repositoryName}
                                                </span>
                                                <Button
                                                    type="button"
                                                    size="xs"
                                                    variant="tertiary"
                                                    aria-label={`Remove ${repo.repositoryName}`}
                                                    onClick={() =>
                                                        removeRepo(
                                                            repo.repositoryId,
                                                        )
                                                    }>
                                                    <Trash2Icon className="size-3.5" />
                                                </Button>
                                            </div>
                                            <div className="flex flex-wrap items-center gap-3">
                                                <div className="flex items-center gap-1.5">
                                                    <span className="text-text-tertiary font-mono text-xs">
                                                        ws/
                                                    </span>
                                                    <div className="w-44">
                                                        <Input
                                                            aria-label={`Mount folder for ${repo.repositoryName}`}
                                                            value={repo.alias}
                                                            onChange={(e) =>
                                                                updateRepo(
                                                                    repo.repositoryId,
                                                                    {
                                                                        alias: e
                                                                            .target
                                                                            .value,
                                                                    },
                                                                )
                                                            }
                                                            aria-invalid={!!err}
                                                        />
                                                    </div>
                                                </div>
                                                {selected.length > 1 && (
                                                    <label className="text-text-secondary flex cursor-pointer items-center gap-2 text-xs">
                                                        <Switch
                                                            size="sm"
                                                            checked={
                                                                repo.pairBranches
                                                            }
                                                            onCheckedChange={(
                                                                pairBranches,
                                                            ) =>
                                                                updateRepo(
                                                                    repo.repositoryId,
                                                                    {
                                                                        pairBranches,
                                                                    },
                                                                )
                                                            }
                                                        />
                                                        Match PR branch names
                                                    </label>
                                                )}
                                            </div>
                                            {err && (
                                                <p
                                                    role="alert"
                                                    className="text-danger text-xs">
                                                    {err}
                                                </p>
                                            )}
                                        </div>
                                    );
                                })}
                            </div>
                        )}
                    </div>

                    <div className="flex flex-col gap-2">
                        <Label>Recipe</Label>
                        <div
                            role="radiogroup"
                            aria-label="Recipe source"
                            className="grid gap-2 sm:grid-cols-2">
                            {(
                                [
                                    {
                                        value: "auto",
                                        title: "Auto-generate with Kody",
                                        hint: "Kody inspects the repositories and saves the recipe in Kodus.",
                                    },
                                    {
                                        value: "manual",
                                        title: "Write recipe YAML",
                                        hint: "Define services, build steps, and health checks now.",
                                    },
                                ] as const
                            ).map((option) => {
                                const active = recipeMode === option.value;
                                return (
                                    <button
                                        key={option.value}
                                        type="button"
                                        role="radio"
                                        aria-checked={active}
                                        onClick={() =>
                                            setRecipeMode(option.value)
                                        }
                                        className={`flex flex-col items-start gap-0.5 rounded-lg border p-3 text-left transition-colors ${
                                            active
                                                ? "border-primary-light/70 bg-primary-light/10"
                                                : "border-card-lv3/60 bg-card-lv1 hover:bg-card-lv2/60"
                                        }`}>
                                        <span className="text-text-primary text-sm font-medium">
                                            {option.title}
                                        </span>
                                        <span className="text-text-tertiary text-xs">
                                            {option.hint}
                                        </span>
                                    </button>
                                );
                            })}
                        </div>

                        {recipeMode === "manual" && (
                            <textarea
                                aria-label="Recipe YAML"
                                value={recipeContent}
                                onChange={(e) =>
                                    setRecipeContent(e.target.value)
                                }
                                placeholder={RECIPE_PLACEHOLDER}
                                rows={8}
                                spellCheck={false}
                                className="border-card-lv3 bg-card-lv1 text-text-primary placeholder:text-text-placeholder focus:ring-ring w-full rounded-lg border p-3 font-mono text-xs leading-relaxed focus:ring-2 focus:outline-none"
                            />
                        )}
                    </div>

                    {create.isError && (
                        <p role="alert" className="text-danger text-sm">
                            {runtimeErrorMessage(create.error, {
                                fallback: "Could not create the environment.",
                            })}
                        </p>
                    )}
                </div>

                <DialogFooter>
                    <Button
                        type="button"
                        size="md"
                        variant="cancel"
                        onClick={() => setOpen(false)}>
                        Cancel
                    </Button>
                    <Button
                        type="button"
                        size="md"
                        variant="primary"
                        disabled={!canSubmit}
                        loading={create.isPending}
                        onClick={submit}>
                        Create environment
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
