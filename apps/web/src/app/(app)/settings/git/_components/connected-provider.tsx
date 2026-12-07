"use client";

import { useState, type ReactNode } from "react";
import { useRouter } from "next/navigation";
import { Button } from "@components/ui/button";
import { Card } from "@components/ui/card";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@components/ui/dropdown-menu";
import { Link } from "@components/ui/link";
import { magicModal } from "@components/ui/magic-modal";
import { toast } from "@components/ui/toaster/use-toast";
import { updateConnection } from "@services/codeManagement/fetch";
import type { RepositorySelection } from "@services/codeManagement/repositorySelection";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import type { getConnections } from "@services/setup/fetch";
import {
    Ellipsis,
    KeyRoundIcon,
    PencilIcon,
    PlayIcon,
    PlusIcon,
    RefreshCcwIcon,
    UsersIcon,
} from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { AuthMode, type AwaitedReturnType } from "src/core/types";
import { cn } from "src/core/utils/components";

import { CODE_MANAGEMENT_PLATFORMS, connectionLabel } from "../_constants";
import { ConnectionAccessModal } from "./_modals/connection-access-modal";
import { RenameConnectionModal } from "./_modals/rename-connection-modal";
import { ResetIntegrationModal } from "./_modals/reset-integration-modal";
import { UpdateTokenIntegrationModal } from "./_modals/update-token-integration-modal";
import { ReviewAllRepositoriesCard } from "./review-all-repositories-card";

// Platforms this card can rotate a token for. GitHub is OAuth-app driven on
// connect so there is no PAT to rotate; Azure Repos and Bitbucket are out too,
// because the modal's upsert carries only a token and a host while Azure
// validates an org name, Bitbucket Cloud authenticates with an email and
// Bitbucket Data Center with BASIC auth - it would blank those or fail.
const UPDATE_TOKEN_PLATFORMS = new Set(["gitlab", "forgejo"]);

export const GitConnectedProvider = ({
    connection,
    connections,
    showConnectionActions = false,
    repositoryCount,
    initialRepositorySelection,
    reviewsAllRepositories = false,
    children,
}: {
    connection: AwaitedReturnType<typeof getConnections>[number];
    /** The workspace's Git connections, to tell unnamed ones apart. */
    connections?: AwaitedReturnType<typeof getConnections>;
    /** A workspace with several connections manages each one here. */
    showConnectionActions?: boolean;
    /** Number of repositories currently configured under this connection. */
    repositoryCount?: number;
    /** Per-connection "review every repository" state; shown inline when provided. */
    initialRepositorySelection?: RepositorySelection;
    /** The sync adds every repository, so adding by hand is hidden. */
    reviewsAllRepositories?: boolean;
    /** Repositories table rendered inside the same connection card. */
    children?: ReactNode;
}) => {
    const router = useRouter();
    const { teamId } = useSelectedTeamId();

    const canCreate = usePermission(Action.Create, ResourceType.GitSettings);
    const canDelete = usePermission(Action.Delete, ResourceType.GitSettings);
    const canUpdate = usePermission(Action.Update, ResourceType.GitSettings);

    const [reviewEnabled, setReviewEnabled] = useState(
        connection.reviewEnabled !== false,
    );
    const [savingReview, setSavingReview] = useState(false);
    const [selectionMode, setSelectionMode] = useState<"manual" | "all">(
        initialRepositorySelection?.mode ??
            (reviewsAllRepositories ? "all" : "manual"),
    );
    const [seenSelectionMode, setSeenSelectionMode] = useState(
        initialRepositorySelection?.mode,
    );
    if (seenSelectionMode !== initialRepositorySelection?.mode) {
        setSeenSelectionMode(initialRepositorySelection?.mode);
        if (initialRepositorySelection?.mode) {
            setSelectionMode(initialRepositorySelection.mode);
        }
    }
    const isReviewAll =
        initialRepositorySelection !== undefined
            ? selectionMode === "all"
            : reviewsAllRepositories;

    const platformKey =
        connection.platformName.toLowerCase() as keyof typeof CODE_MANAGEMENT_PLATFORMS;
    const platform = CODE_MANAGEMENT_PLATFORMS[platformKey];
    const label = connectionLabel(connection, connections);

    // A GitLab connection made through OAuth stays OAuth: the modal saves a
    // token, so offering it there would swap the authentication mode.
    const connectedWithOAuth =
        (connection.config as { authMode?: string } | undefined)?.authMode ===
        AuthMode.OAUTH;

    const canUpdateToken =
        UPDATE_TOKEN_PLATFORMS.has(platformKey) && !connectedWithOAuth;

    const hasConnectionMenuActions =
        showConnectionActions && Boolean(connection.connectionId);
    const showResumeAction = Boolean(connection.connectionId) && !reviewEnabled;
    const hasSecondaryMenuItems =
        hasConnectionMenuActions || canUpdateToken || showResumeAction;

    const repositoriesHref = connection.connectionId
        ? `/settings/git/repositories?connectionId=${encodeURIComponent(connection.connectionId)}`
        : "/settings/git/repositories";

    const repositoryCountLabel =
        repositoryCount === undefined
            ? null
            : repositoryCount === 0
              ? "No repositories"
              : repositoryCount === 1
                ? "1 repository"
                : `${repositoryCount} repositories`;

    const resumeReviews = async () => {
        if (!connection.connectionId) return;
        setSavingReview(true);
        setReviewEnabled(true);
        try {
            await updateConnection({
                teamId,
                connectionId: connection.connectionId,
                reviewEnabled: true,
            });
            router.refresh();
        } catch {
            setReviewEnabled(false);
            toast({
                variant: "warning",
                title: "Could not resume reviews for this connection",
            });
        } finally {
            setSavingReview(false);
        }
    };

    return (
        <Card color="lv1">
            <div className="flex flex-wrap items-center justify-between gap-3 px-5 py-4">
                <div className="flex min-w-0 items-center gap-3">
                    <span className="bg-card-lv2 flex size-9 shrink-0 items-center justify-center rounded-lg *:size-5">
                        <platform.svg />
                    </span>

                    <div className="flex min-w-0 flex-col gap-0.5">
                        <span className="text-text-primary truncate text-sm font-semibold">
                            {label}
                        </span>
                        <span className="text-text-tertiary flex flex-wrap items-center gap-x-1.5 text-xs tabular-nums">
                            {connection.connectionName?.trim() && (
                                <>
                                    <span>{platform.platformName}</span>
                                    {repositoryCountLabel && (
                                        <span aria-hidden>·</span>
                                    )}
                                </>
                            )}
                            {repositoryCountLabel && (
                                <span>{repositoryCountLabel}</span>
                            )}
                            {!reviewEnabled && (
                                <>
                                    <span aria-hidden>·</span>
                                    <span className="text-warning">
                                        Reviews paused
                                    </span>
                                </>
                            )}
                        </span>
                    </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                    {!isReviewAll && (
                        <Link
                            href={repositoriesHref}
                            disabled={!canCreate}
                            noHoverUnderline>
                            <Button
                                size="sm"
                                decorative
                                variant="helper"
                                disabled={!canCreate}
                                leftIcon={<PlusIcon />}>
                                Add repository
                            </Button>
                        </Link>
                    )}

                    <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                            <Button
                                size="icon-sm"
                                variant="helper"
                                aria-label={`Actions for ${label}`}>
                                <Ellipsis />
                            </Button>
                        </DropdownMenuTrigger>

                        <DropdownMenuContent align="end">
                            {showResumeAction && (
                                <DropdownMenuItem
                                    leftIcon={<PlayIcon />}
                                    disabled={!canUpdate || savingReview}
                                    onClick={resumeReviews}>
                                    Resume reviews
                                </DropdownMenuItem>
                            )}

                            {hasConnectionMenuActions && (
                                <>
                                    <DropdownMenuItem
                                        leftIcon={<PencilIcon />}
                                        disabled={!canUpdate}
                                        onClick={() => {
                                            magicModal.show(() => (
                                                <RenameConnectionModal
                                                    teamId={teamId}
                                                    connectionId={
                                                        connection.connectionId!
                                                    }
                                                    currentName={
                                                        connection.connectionName
                                                    }
                                                />
                                            ));
                                        }}>
                                        Rename
                                    </DropdownMenuItem>

                                    <DropdownMenuItem
                                        leftIcon={<UsersIcon />}
                                        disabled={!canUpdate}
                                        onClick={() => {
                                            magicModal.show(() => (
                                                <ConnectionAccessModal
                                                    teamId={teamId}
                                                    connectionId={
                                                        connection.connectionId!
                                                    }
                                                    connectionLabel={label}
                                                />
                                            ));
                                        }}>
                                        Access
                                    </DropdownMenuItem>
                                </>
                            )}

                            {canUpdateToken && (
                                <DropdownMenuItem
                                    leftIcon={<KeyRoundIcon />}
                                    disabled={!canDelete}
                                    onClick={() => {
                                        magicModal.show(() => (
                                            <UpdateTokenIntegrationModal
                                                host={connection.config?.host}
                                                platformKey={platformKey}
                                                platformName={
                                                    platform.platformName
                                                }
                                                teamId={teamId}
                                                connectionId={
                                                    connection.connectionId
                                                }
                                            />
                                        ));
                                    }}>
                                    Update token
                                </DropdownMenuItem>
                            )}

                            {hasSecondaryMenuItems && <DropdownMenuSeparator />}

                            <DropdownMenuItem
                                leftIcon={<RefreshCcwIcon />}
                                className="text-danger"
                                disabled={!canDelete}
                                onClick={() => {
                                    magicModal.show(() => (
                                        <ResetIntegrationModal
                                            platformName={label}
                                            teamId={teamId}
                                            connectionId={
                                                connection.connectionId
                                            }
                                            ownSubscription={
                                                connection.ownSubscription
                                            }
                                            holdsWorkspacePlan={
                                                connection.holdsWorkspacePlan
                                            }
                                            otherConnections={(
                                                connections ?? []
                                            )
                                                .filter(
                                                    (other) =>
                                                        other.connectionId &&
                                                        other.connectionId !==
                                                            connection.connectionId,
                                                )
                                                .map((other) => ({
                                                    connectionId:
                                                        other.connectionId as string,
                                                    label: connectionLabel(
                                                        other,
                                                        connections,
                                                    ),
                                                    ownSubscription:
                                                        other.ownSubscription,
                                                }))}
                                        />
                                    ));
                                }}>
                                Reset connection
                            </DropdownMenuItem>
                        </DropdownMenuContent>
                    </DropdownMenu>
                </div>
            </div>

            {initialRepositorySelection && (
                <ReviewAllRepositoriesCard
                    embedded
                    platformName={connection.platformName}
                    connectionId={connection.connectionId}
                    initialSelection={initialRepositorySelection}
                    onModeChange={setSelectionMode}
                />
            )}

            {children && (
                <div
                    className={cn(
                        "transition-opacity",
                        !reviewEnabled && "opacity-60",
                    )}>
                    {children}
                </div>
            )}
        </Card>
    );
};
