import { DEFAULT_SUITE_CI_EVENTS, SUITE_CI_EVENTS, type SuiteCiEvent } from '@libs/runtime/contracts/suite-ci-events';
import { Inject, Injectable } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import type { RuntimePullRequestObserved } from '@libs/runtime/run';

import { RUNTIME_API_CONFIG, RUNTIME_PRODUCT_ENVIRONMENT_STORE, type ProductEnvironment, type ProductEnvironmentStore, type RuntimeApiConfig } from '../domain/ports';
import { RuntimeSuiteRequester, type SuiteCiOutcome } from './suite-requester.service';

/** Candidate events. The environment chooses which ones start Flows. */
const CI_EVENTS: ReadonlySet<RuntimePullRequestObserved['event']> = new Set(SUITE_CI_EVENTS);

/**
 * CI mode's trigger (docs/runtime/e2e-suites.md section 11): the PR's own events, read by the Run trigger, ask for the suite of
 * the environment the repository is the primary of. Whether it runs is the environment's own switch (`suiteCi`); where that is not set, `API_RUNTIME_SUITE_CI=true` is the default (off otherwise). It never throws and never changes what
 * the Run trigger decided: a suite that cannot be asked for is logged.
 */
@Injectable()
export class RuntimeSuiteCiTrigger {
    private readonly logger = createLogger(RuntimeSuiteCiTrigger.name);

    constructor(
        @Inject(RUNTIME_API_CONFIG) private readonly config: Pick<RuntimeApiConfig, 'suiteCi'>,
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE) private readonly environments: Pick<ProductEnvironmentStore, 'findByRepository' | 'get' | 'listByOrganization'>,
        @Inject(RuntimeSuiteRequester) private readonly requester: Pick<RuntimeSuiteRequester, 'requestCi'>,
    ) {}

    /**
     * `environmentId`: the environment the Proof Run was decided for, so `--all` runs Flows where the Proof runs. A PR's own
     * events run the suite of every environment of the repository whose switch is on and whose scope the PR touches
     * (environment-scope.ts, checked by the requester): one suite and one check per environment. The outcome is the first
     * suite requested, else the first environment's reason.
     */
    async onPullRequest(ev: RuntimePullRequestObserved, environmentId?: string, recovery?: { environmentId: string; headSha: string }): Promise<SuiteCiOutcome | { status: 'skipped'; reason: 'disabled' | 'event' | 'no_environment' | 'failed' }> {
        // `@kody proof --all` asks for it by hand: the environment's switch is for the PR's own events, not for a person who asked.
        const asked = ev.event === 'comment' && ev.flows === true;
        if (!CI_EVENTS.has(ev.event) && !asked) return { status: 'skipped', reason: 'event' };
        try {
            const environments = asked
                ? [environmentId ? await this.environments.get(ev.organizationId, environmentId) : await this.environments.findByRepository(ev.organizationId, ev.repository.id)]
                : recovery
                  ? [await this.recoveryEnvironmentOf(ev, recovery.environmentId)]
                  : await this.ciEnvironmentsOf(ev);
            const outcomes: Array<Awaited<ReturnType<RuntimeSuiteCiTrigger['onPullRequest']>>> = [];
            for (const environment of environments) {
                // One environment that fails to ask never keeps the others of the repository from theirs.
                const outcome = await this.requestFor(ev, environment, asked, recovery).catch((error: unknown) => {
                    this.logger.warn({ message: 'Runtime suite CI trigger failed', context: RuntimeSuiteCiTrigger.name, error: error instanceof Error ? error : undefined, metadata: { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber, environmentId: environment?.environmentId } });
                    return { status: 'skipped', reason: 'failed' } as const;
                });
                outcomes.push(outcome);
            }
            if (environments.length > 1) {
                // Several environments of one repository: what each did, so "why did mine not run" has an answer.
                this.logger.log({
                    message: 'Runtime suite CI trigger: per environment',
                    context: RuntimeSuiteCiTrigger.name,
                    metadata: { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber, outcomes: outcomes.map((o, i) => ({ environmentId: environments[i]?.environmentId, ...o })) },
                });
            }
            return outcomes.find((o) => o.status === 'requested') ?? outcomes[0] ?? { status: 'skipped', reason: 'no_environment' };
        } catch (error) {
            this.logger.warn({ message: 'Runtime suite CI trigger failed', context: RuntimeSuiteCiTrigger.name, error: error instanceof Error ? error : undefined, metadata: { organizationId: ev.organizationId, repositoryId: ev.repository.id, prNumber: ev.prNumber } });
            return { status: 'skipped', reason: 'failed' };
        }
    }

    private async requestFor(
        ev: RuntimePullRequestObserved,
        environment: ProductEnvironment | null,
        asked: boolean,
        recovery?: { environmentId: string; headSha: string },
    ): Promise<SuiteCiOutcome | { status: 'skipped'; reason: 'disabled' | 'event' | 'no_environment' }> {
        if (recovery && (environment?.environmentId !== recovery.environmentId || environment.suiteCi !== true || environment.teamId !== ev.teamId || environment.repositoryName !== ev.repository.name || environment.repositoryId !== ev.repository.id)) return { status: 'skipped', reason: 'disabled' };
        if (!environment) return { status: 'skipped', reason: 'no_environment' };
        // The environment's own switch (Settings, e2e suite) wins; where it is not set the deployment's default decides.
        if (!asked && !(environment.suiteCi ?? this.config.suiteCi)) return { status: 'skipped', reason: 'disabled' };
        const events: readonly SuiteCiEvent[] = environment.suiteCiEvents ?? DEFAULT_SUITE_CI_EVENTS;
        if (!asked && !events.some((event) => event === ev.event)) return { status: 'skipped', reason: 'event' };
        // A push arriving before the webhook is processed must not bypass the event selection.
        const pinHead = !asked && !!environment.suiteCiEvents && !recovery;
        if (pinHead && !ev.headSha) return { status: 'skipped', reason: 'head_changed' };
        return this.requester.requestCi({
            environment,
            prNumber: ev.prNumber,
            ...(pinHead ? { eventHead: ev.headSha } : {}),
            ...(recovery ? { expectedHead: recovery.headSha } : {}),
            ...(asked ? { askedBy: ev.commentId ?? ev.observedAt } : {}),
        });
    }

    /** The environment a recovered head names, among those the PR's own events would run; any other reads as off (requestFor). */
    private async recoveryEnvironmentOf(ev: RuntimePullRequestObserved, environmentId: string): Promise<ProductEnvironment | null> {
        const candidates = await this.ciEnvironmentsOf(ev);
        return candidates.find((e) => e?.environmentId === environmentId) ?? candidates[0] ?? null;
    }

    /**
     * The environments whose suites the PR's own events run: of the environments the repository is the primary of, every
     * one whose switch is on (the deployment's default where it is not set), oldest first; with none on, the oldest, so the
     * answer says the suite is off. A repository in several environments used to get whichever row the lookup returned
     * first, so the one with the switch on never ran.
     */
    private async ciEnvironmentsOf(ev: RuntimePullRequestObserved): Promise<Array<ProductEnvironment | null>> {
        const own = (await this.environments.listByOrganization(ev.organizationId))
            .filter((e) => e.repositoryId === ev.repository.id)
            .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.environmentId.localeCompare(b.environmentId));
        const on = own.filter((e) => e.suiteCi ?? this.config.suiteCi);
        return on.length ? on : [own[0] ?? null];
    }
}
