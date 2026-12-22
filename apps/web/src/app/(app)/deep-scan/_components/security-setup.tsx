"use client";

import type { ReactNode } from "react";
import { SettingsGroup, SettingsRow } from "@components/system/settings-group";
import { Button } from "@components/ui/button";
import { Link } from "@components/ui/link";
import type { SecurityScan } from "@services/security-scans/types";

import type { RepositoryOption } from "./repository-combobox";
import { SchedulesButton } from "./schedules-dialog";
import { ThreatModel } from "./threat-model";

/**
 * The Setup tab: what a team tells the scans, in one place. The settings
 * keep living where they are stored; here is where they are found.
 */
export function SecuritySetup({
    repository,
    cloud = false,
    scan,
    repositories,
    onPick,
}: {
    /** The repository picked in the header, when one is. */
    repository?: { id: string; fullName: string };
    /** The cloud accounts are picked: settings of a repository do not apply. */
    cloud?: boolean;
    /** The latest scan of it: the threat model is built from its map. */
    scan?: SecurityScan;
    repositories: RepositoryOption[];
    onPick: (repository: string) => void;
}) {
    return (
        <div className="flex flex-col gap-5">
            <SettingsGroup aria-label="Scan settings">
                <SettingsRow
                    title="Scheduled scans"
                    control={<SchedulesButton />}
                />
                <SettingsRow
                    title="Cloud accounts"
                    description="Shared by every repository of the team."
                    control={
                        <SettingLink
                            href="/settings/plugins#cloud"
                            label="Manage cloud accounts">
                            Manage
                        </SettingLink>
                    }
                />
                {!cloud && (
                    <SettingsRow
                        title="Linked repositories"
                        description={
                            repository
                                ? "Read together with this one, to confirm what depends on them."
                                : "Pick a repository above to choose the ones read with it."
                        }
                        control={
                            repository && (
                                <SettingLink
                                    href={`/settings/code-review/${repository.id}/linked-repositories`}
                                    label="Manage linked repositories">
                                    Manage
                                </SettingLink>
                            )
                        }
                    />
                )}
            </SettingsGroup>
            {!cloud && (
                <ThreatModel
                    scan={scan}
                    repositories={repository ? [] : repositories}
                    onPick={onPick}
                />
            )}
        </div>
    );
}

const SettingLink = ({
    href,
    label,
    children,
}: {
    href: string;
    label: string;
    children: ReactNode;
}) => (
    <Link href={href} aria-label={label}>
        <Button decorative size="sm" variant="helper">
            {children}
        </Button>
    </Link>
);
