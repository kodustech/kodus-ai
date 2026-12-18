"use client";

import { useEffect, useRef } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { magicModal } from "@components/ui/magic-modal";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import type { getConnections } from "@services/setup/fetch";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import type { AwaitedReturnType } from "src/core/types";

import { getCodeManagementPlatform } from "../_constants";
import { UpdateTokenIntegrationModal } from "./_modals/update-token-integration-modal";
import {
    credentialUpdateOf,
    UPDATE_CREDENTIAL_PARAM,
} from "./credential-update";

/**
 * Opens the credential update of the connection a notice links to
 * (`?updateCredential=<connection>`), when that connection has one; the
 * parameter is dropped either way, so a reload does not open it again.
 */
export const UpdateCredentialFromLink = ({
    connections,
}: {
    connections: AwaitedReturnType<typeof getConnections>;
}) => {
    const router = useRouter();
    const pathname = usePathname();
    const searchParams = useSearchParams();
    const { teamId } = useSelectedTeamId();
    const canDelete = usePermission(Action.Delete, ResourceType.GitSettings);
    const requested = searchParams.get(UPDATE_CREDENTIAL_PARAM);
    const handled = useRef<string | null>(null);

    useEffect(() => {
        if (!requested || handled.current === requested) return;
        handled.current = requested;

        const rest = new URLSearchParams(searchParams.toString());
        rest.delete(UPDATE_CREDENTIAL_PARAM);
        router.replace(rest.size ? `${pathname}?${rest}` : pathname, {
            scroll: false,
        });

        const connection = connections.find(
            (candidate) => candidate.connectionId === requested,
        );
        const update = connection ? credentialUpdateOf(connection) : null;
        if (!connection || !update || !canDelete) return;

        magicModal.show(() => (
            <UpdateTokenIntegrationModal
                host={connection.config?.host}
                platformKey={update.platformKey}
                platformName={
                    getCodeManagementPlatform(connection.platformName)
                        ?.platformName ?? connection.platformName
                }
                teamId={teamId}
                connectionId={connection.connectionId}
                dataCenter={update.dataCenter}
                authMode={update.authMode}
            />
        ));
    }, [
        requested,
        connections,
        canDelete,
        pathname,
        router,
        searchParams,
        teamId,
    ]);

    return null;
};
