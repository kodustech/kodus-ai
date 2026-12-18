"use client";

import { useMemo, useState } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import TagInput from "@components/ui/tag-input";
import { useGetPastReviewers } from "@services/kodyRules/hooks";
import { Check, ChevronsUpDown, X } from "lucide-react";
import { Controller, useFormContext, useWatch } from "react-hook-form";
import { OverrideIndicatorForm } from "src/app/(app)/settings/code-review/_components/override";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
} from "src/core/components/ui/command";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "src/core/components/ui/popover";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { cn } from "src/core/utils/components";

import type { CodeReviewFormType } from "../../../_types";
import { useApprovalTeamsUnavailable } from "../../../../_components/use-code-management-platform";
import { useCodeReviewRouteParams } from "../../../../_hooks";

const MAX_ENTRIES = 100;

/**
 * Who can dismiss Kody's findings: resolve a finding's thread so it stops
 * holding approval, or reply so Kody stops raising it. People are stored by
 * their provider id, picked from the members list; teams are provider slugs.
 * Set for the workspace or a repository, never a directory.
 */
export function FindingDismissalSettings({ canEdit }: { canEdit: boolean }) {
    const { teamId } = useSelectedTeamId();
    const { repositoryId } = useCodeReviewRouteParams();
    const teamsUnavailable = useApprovalTeamsUnavailable();
    const { control } = useFormContext<CodeReviewFormType>();
    const [open, setOpen] = useState(false);
    const users =
        useWatch({ control, name: "findingDismissal.users.value" }) ?? [];

    // "global" is the settings sentinel; the endpoint wants a real repo id.
    const repoParam =
        repositoryId && repositoryId !== "global" ? repositoryId : undefined;
    // Read to name the people already listed, or once the picker opens.
    const { data: people, isLoading } = useGetPastReviewers(
        { teamId, repositoryId: repoParam },
        { enabled: open || users.length > 0 },
    );
    const nameOf = useMemo(() => {
        const names = new Map((people ?? []).map((p) => [p.id, p.name]));
        return (id: string) => names.get(id) ?? id;
    }, [people]);

    return (
        <section className="border-card-lv3/60 bg-card-lv1 space-y-3 rounded-xl border px-5 py-4">
            <h2 className="text-text-primary text-base font-semibold">
                Who can dismiss Kody&apos;s findings
            </h2>
            <p className="text-text-secondary text-sm">
                Anyone can resolve a finding or argue Kody out of it unless you
                list people or teams here. With a list, a finding someone else
                resolves keeps holding automatic approval, and Kody keeps
                raising a finding only they argued with. A code change still
                closes a finding for everyone. Azure Repos and Bitbucket Data
                Center don&apos;t say who resolved a thread, so there any reply
                from someone listed lets anyone&apos;s resolve count.
            </p>

            <Controller
                control={control}
                name="findingDismissal.users.value"
                render={({ field }) => {
                    const selected: string[] = field.value ?? [];
                    const toggle = (id: string) =>
                        field.onChange(
                            selected.includes(id)
                                ? selected.filter((x) => x !== id)
                                : [...selected, id].slice(0, MAX_ENTRIES),
                        );
                    const editable = canEdit && !field.disabled;
                    return (
                        <div className="flex flex-col gap-2">
                            <span className="text-text-primary text-sm font-medium">
                                People
                            </span>
                            {selected.length > 0 && (
                                <div className="flex flex-wrap gap-1.5">
                                    {selected.map((id) => (
                                        <Badge key={id}>
                                            {nameOf(id)}
                                            {editable && (
                                                <button
                                                    type="button"
                                                    aria-label={`Remove ${nameOf(id)}`}
                                                    className="ml-1"
                                                    onClick={() => toggle(id)}>
                                                    <X className="size-3" />
                                                </button>
                                            )}
                                        </Badge>
                                    ))}
                                </div>
                            )}
                            <Popover open={open} onOpenChange={setOpen}>
                                <PopoverTrigger asChild>
                                    <Button
                                        variant="helper"
                                        size="md"
                                        role="combobox"
                                        aria-expanded={open}
                                        className="w-full justify-between sm:w-96"
                                        disabled={!editable}>
                                        {selected.length
                                            ? `${selected.length} ${selected.length === 1 ? "person" : "people"} listed`
                                            : "Add people"}
                                        <ChevronsUpDown className="ml-2 size-4 shrink-0 opacity-50" />
                                    </Button>
                                </PopoverTrigger>
                                <PopoverContent
                                    className="flex w-[var(--radix-popover-trigger-width)] flex-col overflow-hidden p-0"
                                    align="start">
                                    <Command className="flex max-h-[400px] flex-col">
                                        <CommandInput placeholder="Search people..." />
                                        <CommandList className="max-h-[250px] overflow-y-auto">
                                            <CommandEmpty>
                                                {isLoading
                                                    ? "Loading people…"
                                                    : "No one found."}
                                            </CommandEmpty>
                                            <CommandGroup>
                                                {(people ?? []).map(
                                                    (person) => (
                                                        <CommandItem
                                                            key={person.id}
                                                            value={`${person.id}:${person.name}`}
                                                            onSelect={() =>
                                                                toggle(
                                                                    person.id,
                                                                )
                                                            }>
                                                            {person.name}
                                                            <Check
                                                                className={cn(
                                                                    "ml-auto size-4",
                                                                    selected.includes(
                                                                        person.id,
                                                                    )
                                                                        ? "opacity-100"
                                                                        : "opacity-0",
                                                                )}
                                                            />
                                                        </CommandItem>
                                                    ),
                                                )}
                                            </CommandGroup>
                                        </CommandList>
                                    </Command>
                                </PopoverContent>
                            </Popover>
                        </div>
                    );
                }}
            />
            <OverrideIndicatorForm
                fieldName="findingDismissal.users"
                disabled={!canEdit}
            />

            <Controller
                control={control}
                name="findingDismissal.teams.value"
                render={({ field }) => {
                    const teams: string[] = field.value ?? [];
                    // A team already saved stays visible so it can be removed.
                    if (teamsUnavailable && !teams.length) return <></>;
                    return (
                        <div className="flex flex-col gap-2">
                            <label
                                htmlFor="finding-dismissal-teams"
                                className="text-text-primary text-sm font-medium">
                                Teams
                            </label>
                            <TagInput
                                id="finding-dismissal-teams"
                                tags={teams}
                                onTagsChange={field.onChange}
                                maxTags={MAX_ENTRIES}
                                maxLength={200}
                                caseInsensitive
                                commitOnBlur
                                placeholder="e.g. acme/reviewers"
                                disabled={
                                    !canEdit ||
                                    field.disabled ||
                                    teamsUnavailable
                                }
                            />
                            {teamsUnavailable && (
                                <p className="text-danger text-xs">
                                    Team entries are unavailable on this
                                    provider. List people instead.
                                </p>
                            )}
                        </div>
                    );
                }}
            />
            <OverrideIndicatorForm
                fieldName="findingDismissal.teams"
                disabled={!canEdit || teamsUnavailable}
            />
        </section>
    );
}
