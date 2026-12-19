"use client";

import { useState, type FormEvent } from "react";
import { Button } from "@components/ui/button";
import { Label } from "@components/ui/label";
import { Textarea } from "@components/ui/textarea";
import { toast } from "@components/ui/toaster/use-toast";
import { runtimeErrorMessage } from "@services/runtime/model/errors";
import { useUpdateEnvironmentSettings } from "@services/runtime/queries";

// Which pull requests of its repository need this environment, when the repository has several (a monorepo's apps, or
// one product in two shapes such as cloud and self-hosted). The repository's mode still says WHEN Kody Proof runs; the
// scope says WHICH environments a pull request needs (libs/runtime/api/domain/environment-scope.ts).

export type PullRequestScope = {
    paths: string[];
    ignore?: string[];
    diffMentions?: string[];
};

const lines = (text: string) =>
    [...new Set(text.split("\n").map((l) => l.trim()).filter(Boolean))];

/** The scope the three fields describe; null when they are empty (every pull request). */
export const scopeFromFields = (fields: {
    paths: string;
    ignore: string;
    diffMentions: string;
}): PullRequestScope | null => {
    const paths = lines(fields.paths);
    const ignore = lines(fields.ignore);
    const diffMentions = lines(fields.diffMentions);
    if (!paths.length && !diffMentions.length) return null;
    return {
        paths,
        ...(ignore.length ? { ignore } : {}),
        ...(diffMentions.length ? { diffMentions } : {}),
    };
};

export const PullRequestScopeSetting = ({
    environmentId,
    environmentName,
    scope,
    canEdit,
}: {
    environmentId: string;
    environmentName: string;
    scope: PullRequestScope | null;
    canEdit: boolean;
}) => {
    // Remounted with a new `key` when the saved value changes.
    const [paths, setPaths] = useState((scope?.paths ?? []).join("\n"));
    const [ignore, setIgnore] = useState((scope?.ignore ?? []).join("\n"));
    const [diffMentions, setDiffMentions] = useState(
        (scope?.diffMentions ?? []).join("\n"),
    );
    const update = useUpdateEnvironmentSettings();
    const next = scopeFromFields({ paths, ignore, diffMentions });
    const dirty = JSON.stringify(next) !== JSON.stringify(scope ?? null);
    const commandName = environmentName.trim().toLowerCase().replace(/\s+/g, "-");

    const save = (value: PullRequestScope | null) =>
        update.mutate(
            { environmentId, scope: value },
            {
                onSuccess: () =>
                    toast({
                        variant: "success",
                        title: value ? "Scope saved" : "Runs on every pull request",
                        description: "It applies to the next pull request event.",
                    }),
                onError: (error) =>
                    toast({
                        variant: "danger",
                        title: "Couldn't save the scope",
                        description: runtimeErrorMessage(error, {
                            fallback: "Try again in a moment.",
                        }),
                    }),
            },
        );

    const submit = (e: FormEvent) => {
        e.preventDefault();
        if (canEdit && dirty) save(next);
    };

    return (
        <form className="flex flex-col gap-4" onSubmit={submit}>
            <p className="text-text-secondary text-sm">
                When this repository has more than one environment, each pull
                request runs only in the environments whose scope it touches,
                in parallel, each with its own comment and check. Leave every
                field empty to run on every pull request.
            </p>

            <div className="flex flex-col gap-1.5">
                <Label htmlFor="scope-paths">Changed files (one glob per line)</Label>
                <Textarea
                    id="scope-paths"
                    rows={3}
                    placeholder={"apps/mobile/**\npackages/aichef-contract/**"}
                    spellCheck={false}
                    value={paths}
                    disabled={!canEdit}
                    onChange={(e) => setPaths(e.target.value)}
                />
            </div>

            <div className="flex flex-col gap-1.5">
                <Label htmlFor="scope-mentions">
                    Or a changed line naming (one word per line)
                </Label>
                <Textarea
                    id="scope-mentions"
                    rows={2}
                    placeholder={"isSelfHosted\nAPI_CLOUD_MODE"}
                    spellCheck={false}
                    value={diffMentions}
                    disabled={!canEdit}
                    onChange={(e) => setDiffMentions(e.target.value)}
                />
                <p className="text-text-tertiary text-xs">
                    For one product in two shapes: a pull request that adds or
                    removes a line naming one of these words runs here too,
                    wherever the file is.
                </p>
            </div>

            <div className="flex flex-col gap-1.5">
                <Label htmlFor="scope-ignore">Never count (one glob per line)</Label>
                <Textarea
                    id="scope-ignore"
                    rows={2}
                    placeholder={"**/*.md\ndocs/**"}
                    spellCheck={false}
                    value={ignore}
                    disabled={!canEdit}
                    onChange={(e) => setIgnore(e.target.value)}
                />
            </div>

            <div className="flex flex-wrap items-center gap-3">
                <Button
                    type="submit"
                    size="md"
                    variant="primary"
                    disabled={!canEdit || !dirty}
                    loading={update.isPending}>
                    Save
                </Button>
                {scope && (
                    <Button
                        type="button"
                        size="md"
                        variant="cancel"
                        disabled={!canEdit || update.isPending}
                        onClick={() => save(null)}>
                        Run on every pull request
                    </Button>
                )}
            </div>

            <p className="text-text-tertiary text-xs">
                To run it on any pull request, whatever the scope, comment{" "}
                <code>@kody proof {commandName}</code>.
                {!canEdit && " Only an admin of the repository can change it."}
            </p>
        </form>
    );
};
