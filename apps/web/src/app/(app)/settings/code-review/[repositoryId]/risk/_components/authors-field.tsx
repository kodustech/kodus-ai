"use client";

import { useId } from "react";
import { FormControl } from "@components/ui/form-control";
import TagInput from "@components/ui/tag-input";

/** PR openers a risk rule is limited to, or never applies to. */
export function AuthorsField({
    purpose,
    authors,
    teams,
    teamsUnavailable,
    onChange,
}: {
    purpose: "include" | "exclude";
    authors: string[];
    teams: string[];
    teamsUnavailable: boolean;
    onChange: (value: { authors: string[]; teams: string[] }) => void;
}) {
    const id = useId();
    const include = purpose === "include";
    return (
        <section aria-labelledby={id} className="space-y-3">
            <h4 id={id} className="text-text-primary text-sm font-medium">
                {include ? "Included authors" : "Excluded authors"}
            </h4>
            <p className="text-text-secondary text-sm leading-6">
                {include
                    ? "Limit this rule to PRs opened by these people or team members. Empty means everyone."
                    : "Never apply this rule to PRs opened by these people or team members."}
            </p>
            <FormControl.Root>
                <FormControl.Label htmlFor={`${id}-authors`}>
                    Usernames or bots
                </FormControl.Label>
                <TagInput
                    id={`${id}-authors`}
                    tags={authors}
                    onTagsChange={(next) => onChange({ authors: next, teams })}
                    maxTags={50}
                    maxLength={200}
                    caseInsensitive
                    commitOnBlur
                    placeholder={
                        include ? "e.g. alice" : "e.g. dependabot[bot]"
                    }
                />
            </FormControl.Root>
            {/* Shown on a host without teams only so saved ones can be removed. */}
            {(!teamsUnavailable || teams.length > 0) && (
                <FormControl.Root>
                    <FormControl.Label htmlFor={`${id}-teams`}>
                        Teams
                    </FormControl.Label>
                    <TagInput
                        id={`${id}-teams`}
                        tags={teams}
                        onTagsChange={(next) =>
                            onChange({ authors, teams: next })
                        }
                        maxTags={50}
                        maxLength={200}
                        caseInsensitive
                        commitOnBlur
                        placeholder="Add a provider team"
                    />
                    {teamsUnavailable && (
                        <p className="text-danger text-xs">
                            Team conditions are unavailable on this provider.
                            Remove them to save.
                        </p>
                    )}
                </FormControl.Root>
            )}
        </section>
    );
}
