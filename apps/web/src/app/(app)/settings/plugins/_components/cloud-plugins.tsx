"use client";

import { useState } from "react";
import { Button, buttonVariants } from "@components/ui/button";
import { Link } from "@components/ui/link";
import { useGetSelectedRepositories } from "@services/codeManagement/hooks";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    providers,
    useCloudConnections,
    type Provider,
} from "@services/security-scans/cloud";
import { ArrowRight, ChevronRight, FolderGit2, Plus } from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

import { RepositoryCombobox } from "../../../deep-scan/_components/repository-combobox";
import { CloudMark } from "./cloud-mark";
import { SetupSheet, type Panel } from "./cloud-setup-sheet";

const hints = {
    aws: "S3 buckets · CloudFormation",
    gcp: "Cloud Storage · Infrastructure Manager",
    azure: "Blob Storage · Azure Resource Manager",
};
const requirements: Record<Provider, string> = {
    aws: "Enter your AWS account ID, region and bucket names. Deploy the generated role through CloudFormation.",
    gcp: "Enter your Google Cloud project ID, project number and bucket names. Deploy the generated Terraform ZIP with Infrastructure Manager.",
    azure: "Enter your tenant, subscription, resource group and storage accounts. Deploy the generated template in Azure and paste the client ID from Outputs.",
};
export function CloudPlugins() {
    const { teamId } = useSelectedTeamId();
    const {
        data: repos,
        isLoading,
        isError,
        refetch,
    } = useGetSelectedRepositories(teamId, !!teamId);
    const [picked, setPicked] = useState("");
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    const options = (repos ?? []).map((r) => ({
        id: String(r.id),
        fullName: r.organizationName + "/" + r.name,
    }));
    const repo =
        options.find((o) => o.id === picked) ??
        (options.length === 1 ? options[0] : undefined);
    return (
        <section className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-base font-semibold">
                        Cloud connections
                    </h2>
                    <p className="text-text-secondary mt-1 text-sm">
                        Check storage versioning across your cloud environments
                        with Deep Scan.
                    </p>
                </div>
                {options.length > 0 && (
                    <RepositoryCombobox
                        icon={<FolderGit2 />}
                        options={options}
                        value={repo?.id ?? ""}
                        onChange={setPicked}
                        placeholder="Choose repository"
                        loading={isLoading}
                        className="w-full sm:w-60"
                    />
                )}
            </div>
            {isError ? (
                <div
                    role="alert"
                    className="flex items-center justify-between gap-3 text-sm">
                    Could not load repositories.
                    <Button
                        variant="helper"
                        size="sm"
                        onClick={() => refetch()}>
                        Retry
                    </Button>
                </div>
            ) : isLoading || !teamId ? (
                <p role="status">Loading repositories…</p>
            ) : !options.length ? (
                <div className="bg-card-lv1 flex flex-wrap items-center gap-4 rounded-xl border p-4 sm:p-5">
                    <div className="min-w-0 flex-1 basis-60">
                        <h3 className="text-sm font-medium">
                            Add a repository to get started
                        </h3>
                        <p className="text-text-secondary mt-1 text-sm">
                            Choose a repository in Git settings, then return
                            here to connect its cloud environments.
                        </p>
                    </div>
                    <Link
                        href="/settings/git"
                        noHoverUnderline
                        className={buttonVariants({
                            variant: "primary",
                            size: "md",
                        })}>
                        Open Git settings <ArrowRight aria-hidden />
                    </Link>
                </div>
            ) : null}
            <Connections
                key={teamId + repo?.id}
                teamId={teamId}
                repo={repo}
                manage={manage && !isError && !!teamId}
                options={options}
                onPick={setPicked}
            />
        </section>
    );
}
type Repo = { id: string; fullName: string };
function Connections({
    teamId,
    repo,
    manage,
    options,
    onPick,
}: {
    teamId: string;
    repo?: Repo;
    manage: boolean;
    options: Repo[];
    onPick: (id: string) => void;
}) {
    const {
        data = [],
        isError,
        isLoading,
        refetch,
    } = useCloudConnections(teamId, repo?.id);
    const [expanded, setExpanded] = useState<Provider>();
    const [panel, setPanel] = useState<Panel>();
    return (
        <>
            <div className="bg-card-lv1 divide-y overflow-hidden rounded-xl border">
                {(Object.keys(providers) as Provider[]).map((provider) => {
                    const items = data.filter((c) => c.provider === provider);
                    return (
                        <div key={provider} className="px-4 py-4 sm:px-5">
                            <div className="flex items-center gap-3 sm:gap-4">
                                <CloudMark provider={provider} />
                                <div className="min-w-0 flex-1">
                                    <h3 className="text-sm font-medium">
                                        {providers[provider]}
                                    </h3>
                                    <p className="text-text-secondary mt-0.5 text-xs leading-5 sm:text-sm">
                                        {hints[provider]}
                                    </p>
                                </div>
                                {!options.length ? (
                                    <button
                                        type="button"
                                        className="text-text-secondary hover:text-text-primary flex shrink-0 items-center gap-1 py-2 text-xs font-medium sm:text-sm"
                                        aria-expanded={expanded === provider}
                                        aria-controls={"setup-" + provider}
                                        aria-label={
                                            providers[provider] +
                                            " setup requirements"
                                        }
                                        onClick={() =>
                                            setExpanded(
                                                expanded === provider
                                                    ? undefined
                                                    : provider,
                                            )
                                        }>
                                        Setup
                                        <span className="hidden sm:inline">
                                            requirements
                                        </span>
                                        <ChevronRight
                                            aria-hidden
                                            className={
                                                expanded === provider
                                                    ? "size-4 rotate-90"
                                                    : "size-4"
                                            }
                                        />
                                    </button>
                                ) : (
                                    manage && (
                                        <Button
                                            size="sm"
                                            variant="helper"
                                            disabled={isLoading || isError}
                                            onClick={() =>
                                                setPanel({ provider })
                                            }
                                            aria-label={
                                                (items.length
                                                    ? "Add environment to "
                                                    : "Connect ") +
                                                providers[provider]
                                            }
                                            leftIcon={
                                                items.length ? (
                                                    <Plus />
                                                ) : undefined
                                            }>
                                            {items.length ? "Add" : "Connect"}
                                        </Button>
                                    )
                                )}
                            </div>
                            {!options.length && (
                                <p
                                    id={"setup-" + provider}
                                    hidden={expanded !== provider}
                                    className="text-text-secondary mt-3 max-w-2xl text-sm leading-6 sm:ml-14">
                                    {requirements[provider]}
                                </p>
                            )}
                            {items.length > 0 && (
                                <div className="bg-background/50 mt-3 divide-y rounded-lg px-3 sm:ml-14">
                                    {items.map((c) => (
                                        <div
                                            className="flex items-center justify-between gap-2 py-2 text-sm"
                                            key={c.id}>
                                            <span className="truncate">
                                                {c.name}
                                            </span>
                                            <span className="text-text-secondary ml-auto shrink-0 text-xs">
                                                {c.verified === false
                                                    ? "Pending"
                                                    : c.verified
                                                      ? "Verified"
                                                      : null}
                                                {c.verified !== undefined &&
                                                    " · "}
                                                {c.count}{" "}
                                                {c.count === 1
                                                    ? "resource"
                                                    : "resources"}
                                            </span>
                                            {manage && (
                                                <Button
                                                    className="text-text-secondary px-1"
                                                    variant="cancel"
                                                    size="sm"
                                                    rightIcon={<ChevronRight />}
                                                    onClick={() =>
                                                        setPanel({
                                                            provider,
                                                            connection: c,
                                                        })
                                                    }>
                                                    Manage
                                                </Button>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            )}
                        </div>
                    );
                })}
            </div>
            {isError && (
                <p role="alert">
                    Could not load connections. Check your repository access and
                    Deep Scan availability.
                </p>
            )}
            {panel && (
                <SetupSheet
                    {...panel}
                    teamId={teamId}
                    repo={repo}
                    options={options}
                    close={() => setPanel(undefined)}
                    refresh={async (id) => {
                        if (id !== repo?.id) onPick(id);
                        else await refetch();
                    }}
                />
            )}
        </>
    );
}
