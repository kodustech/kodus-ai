"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@components/ui/button";
import { toast } from "@components/ui/toaster/use-toast";
import { isCloudTarget } from "@libs/security-scan/domain/cloud-target";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    securityScansPath,
    startSecurityScan,
} from "@services/security-scans/fetch";
import {
    isSecurityScanActive,
    type SecurityScan,
} from "@services/security-scans/types";
import { useQueryClient } from "@tanstack/react-query";
import { extractRejectionMessage } from "src/core/utils/extract-error-message";

/**
 * Reads one cloud account again with the cloud-only scan (no code, no model
 * spend). One scan of a repository runs at a time, so while the scan that
 * recorded the failure is still running the button waits, and says so.
 */
export const RerunCloudAccount = ({
    scan,
    connectionId,
}: {
    scan: SecurityScan;
    connectionId: string;
}) => {
    const queryClient = useQueryClient();
    // The team's cloud accounts have no repository: their managers scan them.
    const cloud = isCloudTarget(scan.repository);
    const canStart = usePermission(
        cloud ? Action.Manage : Action.Create,
        cloud ? ResourceType.PluginSettings : ResourceType.SecurityScan,
        cloud ? undefined : scan.repository.id,
    );
    const [starting, setStarting] = useState(false);
    const running = isSecurityScanActive(scan);

    const rerun = async () => {
        if (starting || running) return;
        setStarting(true);
        try {
            await startSecurityScan({
                teamId: scan.teamId,
                ...(!cloud && { repositoryId: scan.repository.id }),
                analyses: ["cloud"],
                contextProfile: connectionId,
            });
            await queryClient.invalidateQueries({
                queryKey: [securityScansPath()],
            });
            toast({
                variant: "success",
                title: "Cloud read started",
                description: "Only this account is read again.",
            });
        } catch (error) {
            toast({
                variant: "danger",
                title: "Could not start the cloud read",
                description:
                    extractRejectionMessage(error) ?? "Try again in a moment.",
            });
        } finally {
            setStarting(false);
        }
    };

    return (
        <span className="mt-1 flex flex-wrap items-center gap-x-3 gap-y-1">
            {canStart && (
                <Button
                    type="button"
                    size="xs"
                    variant="secondary"
                    loading={starting}
                    disabled={running}
                    onClick={rerun}>
                    Re-run this account
                </Button>
            )}
            {canStart && running && (
                <span className="text-text-tertiary text-xs">
                    Available when this scan ends
                </span>
            )}
            <Link
                href="/settings/plugins#cloud"
                className="text-primary-light text-xs font-medium hover:underline">
                Open the connection
            </Link>
        </span>
    );
};
