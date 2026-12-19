import { Suspense } from "react";
// eslint-disable-next-line camelcase -- Next.js's own export name
import { redirect, unstable_rethrow } from "next/navigation";
import { Alert, AlertDescription } from "@components/ui/alert";
import { Page } from "@components/ui/page";
import {
    getRepositorySelection,
    type RepositorySelection,
} from "@services/codeManagement/repositorySelection";
import { getWebhookCreationFailures } from "@services/codeManagement/webhookCreationFailures";
import { getRepositoryRows } from "@services/integrations/integrationConfig/fetch";
import { getConnections } from "@services/setup/fetch";
import { ErrorCard } from "src/core/components/ui/error-card";
import {
    Tabs,
    TabsContent,
    TabsList,
    TabsTrigger,
} from "src/core/components/ui/tabs";
import { getGlobalSelectedTeamId } from "src/core/utils/get-global-selected-team-id";
import { getCurrentPathnameOnServerComponents } from "src/core/utils/headers";
import { safeArray } from "src/core/utils/safe-array";
import { getAutoLicenseAssignmentConfig } from "src/lib/services/organizationParameters/fetch";

import { GitProviders } from "./_components/_providers";
import { AddConnectionButton } from "./_components/add-connection";
import { AuthorFilters } from "./_components/author-filters";
import { GitConnectedProvider } from "./_components/connected-provider";
import { inBatches } from "./_components/in-batches";
import { packRepositories } from "./_components/repository-index";
import { UpdateCredentialFromLink } from "./_components/update-credential-from-link";
import { connectionLabel } from "./_constants";

// Ancillary reads fall back, but a session redirect still has to happen.
const orFallback =
    <T,>(fallback: T) =>
    (error: unknown): T => {
        unstable_rethrow(error);
        return fallback;
    };

const MANUAL_SELECTION: RepositorySelection = {
    mode: "manual",
    includeForksAndMirrors: false,
    sync: null,
};

export default async function GitSettings() {
    const teamId = await getGlobalSelectedTeamId();

    let connectionsResult: Awaited<ReturnType<typeof getConnections>> = [];
    let connectedRepositories: Awaited<ReturnType<typeof getRepositoryRows>> =
        [];
    let autoLicenseAssignmentConfig: Awaited<
        ReturnType<typeof getAutoLicenseAssignmentConfig>
    > = undefined;
    let connectionsError = false;

    try {
        [
            connectionsResult,
            connectedRepositories,
            autoLicenseAssignmentConfig,
        ] = await Promise.all([
            getConnections(teamId),
            getRepositoryRows(teamId),
            getAutoLicenseAssignmentConfig().catch(orFallback(undefined)),
        ]);
    } catch (err) {
        unstable_rethrow(err);
        console.error("[GitSettings] error fetching data:", err);
        connectionsError = true;
    }

    const connections = safeArray(connectionsResult);

    // An ancillary read: when it fails, the table says the status could not
    // be loaded rather than showing the healthy "no failures" (#2003 review).
    const readWebhookFailures = (connectionId?: string) =>
        getWebhookCreationFailures(teamId, connectionId)
            .then((failures) => ({ failures, unavailable: false }))
            .catch(
                orFallback({
                    failures: {} as Awaited<
                        ReturnType<typeof getWebhookCreationFailures>
                    >,
                    unavailable: true,
                }),
            );

    const gitConnections = connections.filter(
        (c) => c.category === "CODE_MANAGEMENT",
    );
    const gitConnection = gitConnections[0];
    const workspacePlanReservedUntil =
        gitConnection?.workspacePlanReservedUntil ?? null;
    // Laid out by the workspace's connections, which a member granted only
    // some of them does not all see.
    const severalConnections =
        gitConnections.length > 1 ||
        (gitConnection?.workspaceConnectionCount ?? 0) > 1;

    const readRepositorySelection = (connectionId?: string) =>
        getRepositorySelection(teamId, connectionId)
            .then((selection) => ({ selection, unavailable: false }))
            .catch(
                orFallback({
                    selection: MANUAL_SELECTION,
                    unavailable: true,
                }),
            );

    // Git ids differ per provider and host, so with several connections
    // each one reads its own webhook failures, and repository selection.
    const byConnection = severalConnections
        ? await inBatches(gitConnections, async (connection) => {
              const [webhooks, selectionState] = await Promise.all([
                  readWebhookFailures(connection.connectionId),
                  readRepositorySelection(connection.connectionId),
              ]);
              return { webhooks, selectionState };
          })
        : [];

    const [singleWebhooks, singleSelectionState] =
        !severalConnections && gitConnection
            ? await Promise.all([
                  readWebhookFailures(),
                  readRepositorySelection(gitConnection.connectionId),
              ])
            : [
                  { failures: {}, unavailable: false },
                  { selection: MANUAL_SELECTION, unavailable: false },
              ];
    const repositorySelection = singleSelectionState.selection;

    // Partition once instead of scanning every repository for each connection.
    const repositoriesByConnection = new Map<
        string | undefined,
        typeof connectedRepositories
    >();
    if (severalConnections) {
        for (const repository of connectedRepositories) {
            const { connectionId } = repository;
            const group = repositoriesByConnection.get(connectionId);
            if (group) group.push(repository);
            else repositoriesByConnection.set(connectionId, [repository]);
        }
    }

    const hasFilters = [
        autoLicenseAssignmentConfig,
        ...Object.values(autoLicenseAssignmentConfig?.connections ?? {}),
    ].some(
        (lists) =>
            (lists?.ignoredUsers?.length ?? 0) > 0 ||
            (lists?.allowedUsers?.length ?? 0) > 0,
    );

    const pathname = await getCurrentPathnameOnServerComponents();

    // 1. condition: team has a git provider connected, but no repositories were selected;
    // 2. pathname checking to avoid infinite redirect loop with Parallel Route `/settings/git/repositories`;
    // 3. a team reviewing every repository may have none yet while the first sync runs;
    if (
        gitConnection &&
        !severalConnections &&
        connectedRepositories.length === 0 &&
        repositorySelection.mode !== "all" &&
        pathname === "/settings/git"
    ) {
        redirect("/settings/git/repositories");
    }

    return (
        <Page.Root>
            <Page.Header>
                <Page.TitleContainer>
                    <Page.Title>Repositories</Page.Title>
                    <Page.Description>
                        Which repositories Kody reviews, and which pull request
                        authors it includes or skips.
                    </Page.Description>
                </Page.TitleContainer>

                {gitConnection && (
                    <Page.HeaderActions>
                        <AddConnectionButton />
                    </Page.HeaderActions>
                )}
            </Page.Header>

            <Page.Content>
                {gitConnections.length > 0 && (
                    // A rejected-credential notice links here to open the
                    // credential update of its connection.
                    <Suspense fallback={null}>
                        <UpdateCredentialFromLink
                            connections={gitConnections}
                        />
                    </Suspense>
                )}

                {workspacePlanReservedUntil && (
                    <Alert variant="info">
                        <AlertDescription>
                            The workspace plan and its seats are held for the
                            next Git connection you add, until{" "}
                            {new Date(
                                workspacePlanReservedUntil,
                            ).toLocaleDateString("en-US", {
                                dateStyle: "medium",
                            })}
                            . Then they go to the oldest connection without a
                            subscription of its own.
                        </AlertDescription>
                    </Alert>
                )}

                <Tabs defaultValue="repositories" className="flex flex-col">
                    <TabsList>
                        <TabsTrigger value="repositories">
                            Repositories
                        </TabsTrigger>
                        <TabsTrigger value="filters">
                            <span className="flex items-center gap-2">
                                PR author filters
                                {hasFilters && (
                                    <span
                                        aria-label="Active filters"
                                        className="bg-primary-light size-1.5 rounded-full"
                                    />
                                )}
                            </span>
                        </TabsTrigger>
                        <div className="flex-1" />
                    </TabsList>

                    <TabsContent value="repositories" className="gap-5 pt-5">
                        {connectionsError ? (
                            <ErrorCard
                                variant="card"
                                message="Failed to load connections. Please try again."
                            />
                        ) : severalConnections ? (
                            <div className="flex flex-col gap-5">
                                {gitConnections.map((connection, index) => {
                                    const connectionRepositories =
                                        repositoriesByConnection.get(
                                            connection.connectionId,
                                        ) ?? [];

                                    const connectionSelectionState =
                                        byConnection[index]?.selectionState ?? {
                                            selection: MANUAL_SELECTION,
                                            unavailable: false,
                                        };

                                    return (
                                        <GitConnectedProvider
                                            key={connection.connectionId}
                                            connection={connection}
                                            connections={gitConnections}
                                            repositoryIndex={packRepositories(
                                                connectionRepositories,
                                            )}
                                            webhookFailures={
                                                byConnection[index]?.webhooks
                                                    .failures
                                            }
                                            webhookFailuresUnavailable={
                                                byConnection[index]?.webhooks
                                                    .unavailable
                                            }
                                            initialRepositorySelection={
                                                connectionSelectionState.selection
                                            }
                                            repositorySelectionUnavailable={
                                                connectionSelectionState.unavailable
                                            }
                                            showConnectionActions
                                        />
                                    );
                                })}
                            </div>
                        ) : gitConnection ? (
                            <div className="flex flex-col gap-5">
                                <GitConnectedProvider
                                    connection={gitConnection}
                                    repositoryIndex={packRepositories(
                                        connectedRepositories,
                                    )}
                                    webhookFailures={singleWebhooks.failures}
                                    webhookFailuresUnavailable={
                                        singleWebhooks.unavailable
                                    }
                                    initialRepositorySelection={
                                        repositorySelection
                                    }
                                    repositorySelectionUnavailable={
                                        singleSelectionState.unavailable
                                    }
                                />
                            </div>
                        ) : (
                            <GitProviders />
                        )}
                    </TabsContent>

                    <TabsContent
                        value="filters"
                        className="max-w-3xl gap-5 pt-5">
                        <AuthorFilters
                            teamId={teamId}
                            config={autoLicenseAssignmentConfig}
                            connections={
                                severalConnections
                                    ? gitConnections.map((connection) => ({
                                          connectionId: connection.connectionId,
                                          connectionName: connectionLabel(
                                              connection,
                                              gitConnections,
                                          ),
                                          platformName: connection.platformName,
                                      }))
                                    : gitConnection
                                      ? [{}]
                                      : []
                            }
                        />
                    </TabsContent>
                </Tabs>
            </Page.Content>
        </Page.Root>
    );
}
