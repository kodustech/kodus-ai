import {
    getBYOK,
    getLLMConfigStatus,
    getLLMProviderModels,
} from "@services/organizationParameters/fetch";
import {
    resolveByokModelCost,
    type ByokModelCost,
} from "@services/usage/byok-cost";
import { getSummaryTokenUsage } from "@services/usage/fetch";
import { getGlobalSelectedTeamId } from "src/core/utils/get-global-selected-team-id";
import { getSelectedDateRange } from "src/features/ee/cockpit/_helpers/get-selected-date-range";
import { validateOrganizationLicense } from "src/features/ee/subscription/_services/billing/fetch";

import { LegacyRoutingRedirect } from "./_components/legacy-routing-redirect";
import { ByokPageClient } from "./_components/page.client";
import { isBYOKSubscriptionPlan } from "./_utils";

const COST_SUMMARY_TIMEOUT_MS = 3_000;

async function costLicense(teamId: string) {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    const timeout = new Promise<null>((resolve) => {
        timer = setTimeout(() => {
            resolve(null);
            controller.abort();
        }, 2000);
    });
    return Promise.race([
        validateOrganizationLicense({
            teamId,
            signal: controller.signal,
        }).catch(() => null),
        timeout,
    ]).finally(() => clearTimeout(timer));
}

export default async function ByokPage({
    searchParams,
}: { searchParams?: Promise<{ tab?: string }> } = {}) {
    const params = await searchParams;
    if (params?.tab === "routing") return <LegacyRoutingRedirect />;
    const selectedTeam = getGlobalSelectedTeamId().catch(() => undefined);
    const license = selectedTeam.then((teamId) =>
        teamId ? costLicense(teamId) : null,
    );
    const [byokConfig, llmConfigStatus, teamId, dateRange] = await Promise.all([
        getBYOK().catch(() => null),
        getLLMConfigStatus().catch(() => null),
        selectedTeam,
        getSelectedDateRange(),
    ]);

    // Resolve the catalog independently of billing.
    const hasKodus = (byokConfig?.credentials ?? []).some(
        (c) => c.provider === "kodus",
    );
    const kodusCatalogPromise = hasKodus
        ? getLLMProviderModels("kodus")
              .then((models) =>
                  Object.fromEntries(
                      models.map((m) => [
                          m.id,
                          { name: m.name, pricing: m.pricing },
                      ]),
                  ),
              )
              .catch(() => undefined)
        : Promise.resolve(undefined);

    const subscription = await license;
    const isBYOK = subscription ? isBYOKSubscriptionPlan(subscription) : false;

    // Bounded: the whole page waits on this, and for a high-volume org the
    // summary aggregation can run for minutes. Past the deadline the page
    // renders without cost chips instead of streaming a skeleton forever.
    const summary = subscription
        ? await getSummaryTokenUsage(
              {
                  startDate: dateRange.startDate,
                  endDate: dateRange.endDate,
                  byok: isBYOK,
              },
              { signal: AbortSignal.timeout(COST_SUMMARY_TIMEOUT_MS) },
          ).catch(() => null)
        : null;

    // Per-model cost keyed by BYOKModelConfig.id — the v2 replacement for the
    // removed main/fallback cost pair. Resolved per models[].model.
    // Only when the summary answered: resolving against a timed-out or failed
    // summary would yield "no-usage" and render a false "No usage in this
    // period" chip on every model — no entry renders no chip instead.
    const costByModelId: Record<string, ByokModelCost> = {};
    if (summary) {
        for (const model of byokConfig?.models ?? []) {
            costByModelId[model.id] = resolveByokModelCost(
                model.model,
                summary.byModel,
            );
        }
    }

    // Human label for the window the cost covers (same range as Costs screen).
    const periodDays = Math.max(
        1,
        Math.round(
            (new Date(dateRange.endDate).getTime() -
                new Date(dateRange.startDate).getTime()) /
                86_400_000,
        ),
    );
    const periodLabel = `last ${periodDays} days`;

    // Carry the exact window into the deep-link so the Costs screen opens on the
    // SAME range the chip summed (COCKPIT_PARAM start/end) — otherwise the two
    // screens default differently ("14 days" vs "1 week") and the numbers/period
    // wouldn't match.
    const costRangeQuery = `start=${dateRange.startDate}&end=${dateRange.endDate}`;

    // The Kodus catalog carries the curated names and the list prices the org
    // is billed at; the rows show both so the tariff is visible after saving,
    // not only in the picker. Started above, resolved here.
    const kodusCatalog = await kodusCatalogPromise;

    return (
        <ByokPageClient
            config={byokConfig}
            llmConfigStatus={llmConfigStatus}
            teamId={teamId ?? undefined}
            costByModelId={costByModelId}
            periodLabel={periodLabel}
            costRangeQuery={costRangeQuery}
            kodusCatalog={kodusCatalog}
        />
    );
}
