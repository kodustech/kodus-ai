import { BadGatewayException, BadRequestException, HttpException, HttpStatus, Inject, Injectable, NotFoundException, Optional, ServiceUnavailableException } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { RUN_REPO_TOKENS_CALLS_MAX, RUN_REPO_TOKENS_TOO_MANY, RunRepoTokensRequestSchema, type RunRepoTokensResponse } from '@libs/runtime/run/run-repo-tokens';

import { RUNTIME_API_CONFIG, RUNTIME_CLOCK, RUNTIME_PRODUCT_ENVIRONMENT_STORE, RUNTIME_RUN_PROJECTION_STORE, type Clock, type ProductEnvironmentStore, type RunProjectionReader, type RuntimeApiConfig } from '../../domain/ports';
import { RUNTIME_SETUP_CALL_COUNTER, type SetupCallCounter } from '../../domain/setup-calls';
import { errorNameOf, withFailureContext } from '../failure-context';
import { RuntimeRunRequestBuilder } from '../run-request-builder.service';
import { RuntimeRunEnqueuer } from '../runtime-run-enqueuer.service';
import { runtimeWorkerScope } from '../runtime-worker-scope';

/**
 * POST /internal/runtime/run-repo-tokens (contract: libs/runtime/run/
 * run-repo-tokens.ts). A Run's download tokens are minted when it is
 * requested and live an hour; one that waited that long for room on a cell
 * asks for new ones with its Run token before it acquires again. Each is a
 * contents:read token of one repository (or its source ticket), sealed for
 * the runId like the request's; none is logged or answered in the clear.
 */
@Injectable()
export class RuntimeRunRepoTokensUseCase {
    private readonly logger = createLogger(RuntimeRunRepoTokensUseCase.name);

    constructor(
        @Inject(RUNTIME_API_CONFIG)
        private readonly config: RuntimeApiConfig,
        @Inject(RUNTIME_CLOCK)
        private readonly now: Clock,
        @Inject(RUNTIME_RUN_PROJECTION_STORE)
        private readonly runs: RunProjectionReader,
        private readonly requests: RuntimeRunRequestBuilder,
        @Inject(RUNTIME_SETUP_CALL_COUNTER)
        private readonly calls: SetupCallCounter,
        // A multi-repository Run's other repositories (its stored target) get fresh tokens too.
        @Optional()
        private readonly enqueuer?: RuntimeRunEnqueuer,
        @Optional()
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments?: Pick<ProductEnvironmentStore, 'get'>,
    ) {}

    async execute(input: { authorization?: string; body: unknown }): Promise<RunRepoTokensResponse> {
        const parsed = RunRepoTokensRequestSchema.safeParse(input.body);
        if (!parsed.success) throw new BadRequestException(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; '));
        // The token's Run and attempt, still live, of the token's org, repository, PR and team; anything else is refused there.
        const { claims, run } = await runtimeWorkerScope({ config: this.config, now: this.now, runs: this.runs }, input.authorization, parsed.data.scope);
        if (!this.config.secretSealKey) {
            throw new ServiceUnavailableException('API_RUNTIME_SECRET_SEAL_KEY is not configured; the download token is not handed over plain');
        }

        const meta = { organizationId: run.organizationId, runId: run.runId, attempt: run.attempt };
        // Each refusal below is logged once, by the API's exception filter, with these ids on the exception.
        const counted = await this.calls.take(`run-repo-tokens\0${run.runId}\0${run.attempt}`, RUN_REPO_TOKENS_CALLS_MAX, new Date(claims.exp * 1000)).catch((e: unknown) => {
            throw withFailureContext(new ServiceUnavailableException('The Run call counter is unavailable; ask again'), meta, e);
        });
        if (!counted) {
            throw withFailureContext(
                new HttpException({ statusCode: HttpStatus.TOO_MANY_REQUESTS, code: RUN_REPO_TOKENS_TOO_MANY, message: 'This Run asked for more download tokens than its boots need' }, HttpStatus.TOO_MANY_REQUESTS),
                meta,
            );
        }

        let minted: { repoToken: string; prRepoToken: string };
        let workspace: RunRepoTokensResponse['workspace'];
        try {
            // Independent mints: the members' do not wait for the PR repository's.
            [minted, workspace] = await Promise.all([
                this.requests.mintRepoTokens({ organizationId: run.organizationId, teamId: run.teamId, repositoryId: run.repositoryId, repositoryName: run.repositoryName, runId: run.runId, ...(await this.checkoutOf(run)) }),
                this.memberTokens(run),
            ]);
        } catch (e) {
            // The issuer's own refusals are product-authored; anything else may carry request details, so only its name rides along.
            const context = { ...meta, errorName: errorNameOf(e) };
            if (e instanceof HttpException) throw withFailureContext(e, context);
            throw withFailureContext(new BadGatewayException('The repository download token could not be issued'), context);
        }
        this.logger.log({
            message: 'Runtime run repo tokens issued',
            context: RuntimeRunRepoTokensUseCase.name,
            metadata: { ...meta, repositories: 1 + (workspace?.length ?? 0) },
        });
        return { ...minted, ...(workspace ? { workspace } : {}) };
    }

    /** The Run's commits when its repository is the environment's primary (the one whose recipe lists submodules). */
    private async checkoutOf(run: { organizationId: string; environmentId: string; repositoryId: string; baseSha: string; headSha: string }) {
        const env = await this.environments?.get(run.organizationId, run.environmentId);
        return env?.repositoryId === run.repositoryId ? { checkout: { environmentId: run.environmentId, baseSha: run.baseSha, headSha: run.headSha } } : {};
    }

    /** Fresh tokens of every other repository a multi-repository Run pinned (its stored target); none for a Run of one. */
    private async memberTokens(run: { runId: string; organizationId: string; environmentId: string }) {
        const target = await this.enqueuer?.storedTarget(run.runId);
        if (!target?.workspace?.some((r) => r.source !== 'pull_request')) return undefined;
        // A Run with other repositories whose target or environment cannot be read gets no tokens at all: tokens for the PR
        // repository alone would boot it without its members' sources.
        const env = target.organizationId === run.organizationId ? await this.environments?.get(run.organizationId, run.environmentId) : undefined;
        if (!env) throw new NotFoundException("This Run's other repositories cannot be read: its environment is gone");
        return this.requests.mintMemberTokens({ env, runId: run.runId, refs: target.workspace });
    }
}
