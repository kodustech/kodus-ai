"use client";

import { useState, type ReactNode } from "react";
import { SettingsGroup, SettingsRow } from "@components/system/settings-group";
import { Button } from "@components/ui/button";
import { Link } from "@components/ui/link";
import { Switch } from "@components/ui/switch";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { providers, useCloudConnections } from "@services/security-scans/cloud";
import { usePackageCheck } from "@services/security-scans/package-check";
import type { SecurityScan } from "@services/security-scans/types";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { AlertsHelp } from "./alerts-recheck";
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
                <CloudAccountsRow />
                {!cloud && (
                    <VulnerabilityAlerts
                        key={repository?.id}
                        repositoryId={repository?.id}
                    />
                )}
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

/**
 * On or off for the picked repository. Off leaves what its scans check as it
 * is, and says so: package names may still be sent when one runs.
 */
const VulnerabilityAlerts = ({ repositoryId }: { repositoryId?: string }) => {
    const { teamId } = useSelectedTeamId();
    const manage = usePermission(
        Action.Create,
        ResourceType.SecurityScan,
        repositoryId,
    );
    const { saved, isError, save } = usePackageCheck(teamId, repositoryId);
    const [busy, setBusy] = useState(false);
    const [failed, setFailed] = useState(false);
    const change = async (alerts: boolean) => {
        setBusy(true);
        setFailed(false);
        try {
            await save({ alerts });
        } catch {
            setFailed(true);
        } finally {
            setBusy(false);
        }
    };
    return (
        <SettingsRow
            title="Vulnerability alerts"
            inlineControl
            description={
                !repositoryId
                    ? "Pick a repository above to be told when one of its packages gets a new vulnerability."
                    : "Be told when a package this repository uses gets a new vulnerability. Sends package names and versions, private npm names included, to OSV.dev, a public database. Also the names of the GitHub Actions it uses, except those from the owner of the repository."
            }
            control={
                repositoryId &&
                saved &&
                (manage ? (
                    <Switch
                        size="sm"
                        aria-label="Vulnerability alerts"
                        checked={saved.alerts}
                        loading={busy}
                        disabled={busy}
                        onCheckedChange={change}
                    />
                ) : (
                    <span className="text-text-secondary text-sm">
                        {saved.alerts ? "On" : "Off"}
                    </span>
                ))
            }>
            {repositoryId && (
                <div className="flex flex-col gap-2 text-xs">
                    {(isError || failed) && (
                        <p role="alert" className="text-danger">
                            {failed
                                ? "We couldn’t save this. Try again."
                                : "We couldn’t load this setting. Reload the page."}
                        </p>
                    )}
                    {saved?.check && !saved.alerts && (
                        <p className="text-text-secondary">
                            Deep scans still check its packages on OSV.dev when
                            you run them with Dependencies.
                        </p>
                    )}
                    <AlertsHelp />
                </div>
            )}
        </SettingsRow>
    );
};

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

/** Which accounts are connected, to who may manage them; the link says the same. */
function CloudAccountsRow() {
    const { teamId } = useSelectedTeamId();
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    const { data } = useCloudConnections(manage ? teamId : undefined);
    const connected = (data ?? []).filter((c) => c.verified);
    const working = connected.filter((c) => !c.signInFailedAt);
    const failing = connected.filter((c) => c.signInFailedAt);
    const named = (list: typeof connected) =>
        list.map((c) => `${c.name} (${providers[c.provider]})`).join(", ");
    return (
        <SettingsRow
            title="Cloud accounts"
            description={
                connected.length
                    ? [
                          working.length &&
                              `${named(working)} connected. Shared by every repository of the team.`,
                          failing.length &&
                              `${named(failing)} not read: the sign-in is failing.`,
                      ]
                          .filter(Boolean)
                          .join(" ")
                    : data?.length
                      ? "A connection is waiting to be finished."
                      : data
                        ? "None connected yet. One account serves every repository of the team."
                        : "Shared by every repository of the team."
            }
            control={
                <SettingLink
                    href="/settings/plugins#cloud"
                    label={
                        data && !data.length
                            ? "Connect a cloud account"
                            : "Manage cloud accounts"
                    }>
                    {data && !data.length ? "Connect" : "Manage"}
                </SettingLink>
            }
        />
    );
}
