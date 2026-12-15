"use client";

import { MachineTimeToday } from "@components/runtime/machine-time-today";
import { RuntimeSection } from "@components/runtime/section";
import { RuntimeUsageContent } from "@components/runtime/usage-report";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";

/** Machine usage and the daily machine limit. */
export const RuntimeMachinesTab = () => {
    // The organization's daily limit is organization-wide, like the token budget on the Runtime settings page.
    const canEditOrg = usePermission(
        Action.Update,
        ResourceType.OrganizationSettings,
    );
    return (
        <div className="flex flex-col gap-6">
            <RuntimeUsageContent />
            <RuntimeSection title="Today">
                <MachineTimeToday canEdit={canEditOrg} />
            </RuntimeSection>
        </div>
    );
};
