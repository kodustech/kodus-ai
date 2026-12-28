import { Suspense } from "react";
import {
    Breadcrumb,
    BreadcrumbItem,
    BreadcrumbLink,
    BreadcrumbList,
    BreadcrumbPage,
    BreadcrumbSeparator,
} from "@components/ui/breadcrumb";
import { Page } from "@components/ui/page";
import { getGlobalSelectedTeamId } from "src/core/utils/get-global-selected-team-id";

import { ConnectionSubscriptionProvider } from "../_providers/connection-subscription-provider";
import { getBillingConnectionId } from "../_services/billing/billing-connection.server";
import {
    getPlans,
    getUsersWithLicense,
    validateOrganizationLicense,
} from "../_services/billing/fetch";
import type { Plan } from "../_services/billing/types";
import {
    TokenProjectionSection,
    TokenProjectionSkeleton,
} from "./_components/token-projection";
import { fetchPopularModels } from "./_services/models";
import { ChoosePlanPageClient } from "./page.client";

type PlansObject = Record<
    "free" | "teams_byok" | "enterprise",
    Plan | undefined
>;

function organizePlans(plans: Plan[]): PlansObject {
    return plans.reduce((acc, current) => {
        if (current.type === "contact") {
            acc.enterprise = current;
        } else if (current.id === "free_byok") {
            acc.free = current;
        } else if (current.id === "teams_byok") {
            acc.teams_byok = current;
        }
        return acc;
    }, {} as PlansObject);
}

export default async function ChoosePlanPage() {
    const teamId = await getGlobalSelectedTeamId();
    // Set only while the workspace has several Git connections.
    const connectionId = await getBillingConnectionId(teamId);

    // Fast fetches - these load quickly
    const [plansData, license, simulatorModels, usersWithAssignedLicense] =
        await Promise.all([
            getPlans().catch(() => ({ plans: [] as Plan[] })),
            validateOrganizationLicense({ teamId, connectionId }).catch(
                () => null,
            ),
            fetchPopularModels().catch(() => []),
            connectionId
                ? getUsersWithLicense({ teamId, connectionId }).catch(() => [])
                : [],
        ]);

    const plansObject = organizePlans(plansData.plans);
    // Billing answers every connection but the primary with its
    // connectionId; the workspace's plan (the primary's) carries none.
    const nonPrimaryConnection = Boolean(
        connectionId &&
        (license as { connectionId?: string } | null)?.connectionId,
    );

    const page = (
        <Page.Root>
            <Page.Header>
                <div className="flex w-full flex-col gap-1">
                    <Breadcrumb className="mb-1">
                        <BreadcrumbList>
                            <BreadcrumbItem>
                                <BreadcrumbLink href="/settings/subscription">
                                    Subscription
                                </BreadcrumbLink>
                            </BreadcrumbItem>
                            <BreadcrumbSeparator />
                            <BreadcrumbItem>
                                <BreadcrumbPage>Choose plan</BreadcrumbPage>
                            </BreadcrumbItem>
                        </BreadcrumbList>
                    </Breadcrumb>
                    <Page.Title className="text-balance">
                        Choose your plan
                    </Page.Title>
                </div>
            </Page.Header>
            <Page.Content>
                <ChoosePlanPageClient
                    plans={plansObject}
                    nonPrimaryConnection={nonPrimaryConnection}
                    simulatorModels={simulatorModels}
                    tokenProjectionSlot={
                        <Suspense fallback={<TokenProjectionSkeleton />}>
                            <TokenProjectionSection
                                license={license}
                                simulatorModels={simulatorModels}
                            />
                        </Suspense>
                    }
                />
            </Page.Content>
        </Page.Root>
    );

    // The plans are the selected connection's: its plan is the current one,
    // not the workspace's, as on the Subscription page.
    if (!connectionId) return page;
    return (
        <ConnectionSubscriptionProvider
            license={license}
            usersWithAssignedLicense={usersWithAssignedLicense}>
            {page}
        </ConnectionSubscriptionProvider>
    );
}
