"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@components/ui/dialog";
import { Label } from "@components/ui/label";
import { magicModal } from "@components/ui/magic-modal";
import { RadioGroup } from "@components/ui/radio-group";
import { toast } from "@components/ui/toaster/use-toast";
import { useAsyncAction } from "@hooks/use-async-action";
import { useReactQueryInvalidateQueries } from "@hooks/use-invalidate-queries";
import { useTimeout } from "@hooks/use-timeout";
import {
    deleteIntegration,
    deleteIntegrationAndRepositories,
} from "@services/codeManagement/fetch";
import { INTEGRATION_CONFIG } from "@services/integrations/integrationConfig";
import { PARAMETERS_PATHS } from "@services/parameters";
import { ParametersConfigKey } from "@services/parameters/types";
import { IntegrationCategory } from "src/core/types";
import { revalidateServerSidePath } from "src/core/utils/revalidate-server-side";
import { isSelfHosted } from "src/core/utils/self-hosted";

/** The plan goes to the next connection added, held for 30 days. */
const NEXT_CONNECTION = "next";

type DeleteMemberModalProps = {
    teamId: string;
    platformName: string;
    /** The Git connection to reset; the workspace's only one when absent. */
    connectionId?: string;
    /** Billed on a subscription of its own; null when that could not be read. */
    ownSubscription?: boolean | null;
    /**
     * Holds the workspace plan and seats; the reset then asks where they go.
     * Null when billing could not be read: the reset asks all the same.
     */
    holdsWorkspacePlan?: boolean | null;
    /** The workspace's other Git connections, which could take the plan. */
    otherConnections?: Array<{
        connectionId: string;
        label: string;
        ownSubscription?: boolean | null;
    }>;
};

export const ResetIntegrationModal = ({
    teamId,
    platformName,
    connectionId,
    ownSubscription,
    holdsWorkspacePlan,
    otherConnections = [],
}: DeleteMemberModalProps) => {
    const [enabled, setEnabled] = useState(false);
    // Only a connection known to have no subscription of its own can take
    // the plan; the server refuses the others.
    const planTargets = otherConnections.filter(
        (connection) => connection.ownSubscription === false,
    );
    const asksWherePlanGoes =
        !isSelfHosted &&
        holdsWorkspacePlan !== false &&
        otherConnections.length > 0;
    const [planTo, setPlanTo] = useState(NEXT_CONNECTION);
    const workspacePlanTo = asksWherePlanGoes ? planTo : undefined;
    const { invalidateQueries, resetQueries, generateQueryKey } =
        useReactQueryInvalidateQueries();

    useTimeout(() => {
        setEnabled(true);
    }, 3000);

    const [handleDelete, { loading }] = useAsyncAction(async () => {
        magicModal.lock();

        try {
            await deleteIntegration(teamId, connectionId, workspacePlanTo);

            toast({
                variant: "success",
                title: "Integration deleted successfully",
            });

            await Promise.all([
                invalidateQueries({
                    type: "all",
                    queryKey: generateQueryKey(
                        INTEGRATION_CONFIG.GET_INTEGRATION_CONFIG_BY_CATEGORY,
                        {
                            params: {
                                teamId: teamId,
                                integrationCategory:
                                    IntegrationCategory.CODE_MANAGEMENT,
                            },
                        },
                    ),
                }),
                resetQueries({
                    type: "all",
                    queryKey: generateQueryKey(PARAMETERS_PATHS.GET_BY_KEY, {
                        params: {
                            key: ParametersConfigKey.CENTRALIZED_CONFIG,
                            teamId,
                        },
                    }),
                }),
                revalidateServerSidePath("/settings/git"),
            ]);
        } catch (error) {
            toast({
                variant: "warning",
                title: "Error deleting integration",
                description: "Please try again later",
            });
        } finally {
            magicModal.hide();
        }
    });

    const [
        handleDeleteIntegrationAndRepositories,
        { loading: loadingDeleteAll },
    ] = useAsyncAction(async () => {
        magicModal.lock();

        try {
            await deleteIntegrationAndRepositories(
                teamId,
                connectionId,
                workspacePlanTo,
            );

            toast({
                variant: "success",
                title: "Integration and repositories deleted successfully",
            });

            await Promise.all([
                invalidateQueries({
                    type: "all",
                    queryKey: generateQueryKey(
                        INTEGRATION_CONFIG.GET_INTEGRATION_CONFIG_BY_CATEGORY,
                        {
                            params: {
                                teamId: teamId,
                                integrationCategory:
                                    IntegrationCategory.CODE_MANAGEMENT,
                            },
                        },
                    ),
                }),
                resetQueries({
                    type: "all",
                    queryKey: generateQueryKey(PARAMETERS_PATHS.GET_BY_KEY, {
                        params: {
                            key: ParametersConfigKey.CODE_REVIEW_CONFIG,
                            teamId,
                        },
                    }),
                }),
                resetQueries({
                    type: "all",
                    queryKey: generateQueryKey(
                        PARAMETERS_PATHS.GET_CODE_REVIEW_PARAMETER,
                        {
                            params: {
                                teamId,
                            },
                        },
                    ),
                }),
                resetQueries({
                    type: "all",
                    queryKey: generateQueryKey(PARAMETERS_PATHS.GET_BY_KEY, {
                        params: {
                            key: ParametersConfigKey.CENTRALIZED_CONFIG,
                            teamId,
                        },
                    }),
                }),
                revalidateServerSidePath("/settings/git"),
            ]);
        } catch (error) {
            toast({
                variant: "warning",
                title: "Error deleting integration and repositories",
                description: "Please try again later",
            });
        } finally {
            magicModal.hide();
        }
    });

    return (
        <Dialog open onOpenChange={() => magicModal.hide()}>
            <DialogContent className="w-md">
                <DialogHeader>
                    <DialogTitle>
                        Remove integration with{" "}
                        <strong className="text-danger">{platformName}</strong>?
                    </DialogTitle>
                </DialogHeader>

                {connectionId && (
                    <p className="text-sm">
                        Only this connection is removed. The workspace&apos;s
                        other Git connections and their repositories stay as
                        they are.
                    </p>
                )}

                {ownSubscription === true && (
                    <p className="text-danger text-sm">
                        This connection has a subscription of its own. Removing
                        it does not cancel that subscription: cancel it from
                        Subscription first, or it keeps billing. Connecting
                        again starts a new connection on the free plan.
                    </p>
                )}
                {asksWherePlanGoes && (
                    <div className="flex flex-col gap-3">
                        <p className="text-sm">
                            {holdsWorkspacePlan === true
                                ? "This connection holds the workspace plan and its seats. Where should they go?"
                                : "Whether this connection holds the workspace plan could not be checked. If it does, where should the plan and its seats go?"}
                        </p>
                        <RadioGroup.Root
                            value={planTo}
                            onValueChange={setPlanTo}
                            disabled={loading || loadingDeleteAll}
                            className="gap-2">
                            <Label className="flex cursor-pointer items-start gap-3 text-sm">
                                <RadioGroup.Item
                                    value={NEXT_CONNECTION}
                                    className="mt-0.5"
                                />
                                <span className="flex flex-col gap-0.5">
                                    <span className="text-text-primary">
                                        The connection I add next
                                    </span>
                                    <span className="text-text-secondary text-xs font-normal">
                                        The other connections keep their own
                                        plan until then. If none is added within
                                        30 days, the plan goes to the oldest
                                        connection without a subscription of its
                                        own.
                                    </span>
                                </span>
                            </Label>
                            {planTargets.map((connection) => (
                                <Label
                                    key={connection.connectionId}
                                    className="flex cursor-pointer items-start gap-3 text-sm">
                                    <RadioGroup.Item
                                        value={connection.connectionId}
                                        className="mt-0.5"
                                    />
                                    <span className="flex flex-col gap-0.5">
                                        <span className="text-text-primary">
                                            {connection.label}
                                        </span>
                                        <span className="text-text-secondary text-xs font-normal">
                                            Takes the plan and its seats now.
                                        </span>
                                    </span>
                                </Label>
                            ))}
                        </RadioGroup.Root>
                    </div>
                )}

                {ownSubscription === null && (
                    <p className="text-sm">
                        Whether this connection has a subscription of its own
                        could not be checked. Look at Subscription before
                        removing it: removing does not cancel a subscription.
                    </p>
                )}

                <DialogFooter className="flex flex-col gap-3">
                    <Button
                        size="md"
                        variant="tertiary"
                        loading={!enabled || loadingDeleteAll}
                        onClick={handleDeleteIntegrationAndRepositories}
                        className="w-full">
                        Reset integration and remove repositories config
                    </Button>

                    <div className="flex gap-2">
                        <Button
                            size="md"
                            variant="helper"
                            loading={!enabled || loading}
                            onClick={handleDelete}
                            className="flex-1">
                            Just reset the integration
                        </Button>

                        <Button
                            size="md"
                            variant="cancel"
                            onClick={() => magicModal.hide()}
                            className="w-[30%]">
                            Cancel
                        </Button>
                    </div>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
