"use client";

import type { ReactNode } from "react";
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
    scan,
    repositories,
    onPick,
}: {
    /** The repository picked in the header, when one is. */
    repository?: { id: string; fullName: string };
    /** The latest scan of it: the threat model is built from its map. */
    scan?: SecurityScan;
    repositories: RepositoryOption[];
    onPick: (repository: string) => void;
}) {
    return (
        <div className="flex flex-col gap-4">
            <Setting
                title="Scheduled scans"
                description="Scans that run on their own."
                action={<SchedulesButton />}
            />
            <Setting
                title="Cloud accounts"
                description="The accounts a scan reads, for every repository of the team."
                action={
                    <SettingLink href="/settings/plugins#cloud">
                        Manage
                    </SettingLink>
                }
            />
            <Setting
                title="Linked repositories"
                description={
                    repository
                        ? "The repositories a scan reads to confirm what depends on them."
                        : "Pick a repository above to choose the ones a scan reads with it."
                }
                action={
                    repository && (
                        <SettingLink
                            href={`/settings/code-review/${repository.id}/linked-repositories`}>
                            Edit
                        </SettingLink>
                    )
                }
            />
            <section
                aria-label="Threat model settings"
                className="bg-card-lv1 flex flex-col gap-4 rounded-xl p-5">
                <ThreatModel
                    scan={scan}
                    repositories={repository ? [] : repositories}
                    onPick={onPick}
                />
            </section>
        </div>
    );
}

function Setting({
    title,
    description,
    action,
}: {
    title: string;
    description: string;
    action?: ReactNode;
}) {
    return (
        <section className="bg-card-lv1 flex flex-wrap items-center justify-between gap-3 rounded-xl p-5">
            <div className="flex min-w-0 flex-col gap-0.5">
                <h2 className="text-sm font-semibold">{title}</h2>
                <p className="text-text-secondary text-sm">{description}</p>
            </div>
            {action}
        </section>
    );
}

const SettingLink = ({
    href,
    children,
}: {
    href: string;
    children: ReactNode;
}) => (
    <Link
        href={href}
        className="text-text-primary text-sm font-medium underline underline-offset-4">
        {children}
    </Link>
);
