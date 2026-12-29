import { Inject, Injectable } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { DEFAULT_FORK_PULL_REQUEST_POLICY } from '@libs/runtime/contracts/enums';
import { OTHER_ENVIRONMENT_NAME_MAX, type FileOfOtherEnvironment } from '@libs/runtime/contracts/other-environments';

import { clipChars } from '@libs/runtime/redaction/redaction';

import { filesOfOtherEnvironments, scopeOf } from '../domain/environment-scope';
import {
    RUNTIME_ENVIRONMENT_SETUP_READER,
    RUNTIME_PRODUCT_ENVIRONMENT_STORE,
    type ProductEnvironment,
    type ProductEnvironmentStore,
    type PullRequestDiff,
    type RuntimeEnvironmentSetupReader,
} from '../domain/ports';

/**
 * Which changed files of a PR belong to another environment of the same repository (environment-scope.ts): the Run
 * names them as that environment's and does not count them as its own untested changes. Only an environment that runs
 * on the same PRs counts: set up, of the same team and with the same rule for forks (the switches that decide a Run are
 * the repository's, the team's and that rule). One that tests nothing leaves its files with this Run.
 */
@Injectable()
export class RuntimeOtherEnvironmentsFiles {
    private readonly logger = createLogger(RuntimeOtherEnvironmentsFiles.name);

    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: Pick<ProductEnvironmentStore, 'listByRepository'>,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER)
        private readonly setups: Pick<RuntimeEnvironmentSetupReader, 'statuses'>,
    ) {}

    /** Nothing when a read fails: the Run then counts every file as its own, as it did before. */
    async of(env: Pick<ProductEnvironment, 'environmentId' | 'organizationId' | 'repositoryId'>, diff: PullRequestDiff): Promise<FileOfOtherEnvironment[]> {
        try {
            const all = (await this.environments.listByRepository?.(env.organizationId, env.repositoryId)) ?? [];
            const self = all.find((e) => e.environmentId === env.environmentId);
            const scope = scopeOf(self?.scope);
            if (!self || !scope) return [];
            const alike = (e: ProductEnvironment) => e.teamId === self.teamId && forksOf(e) === forksOf(self);
            const others = all.filter((e) => e.environmentId !== env.environmentId && alike(e)).map((e) => ({ environmentId: e.environmentId, name: nameOf(e), scope: scopeOf(e.scope) }));
            // Most PRs stay inside one environment: the setups are read only when a file is another's.
            if (!filesOfOtherEnvironments(scope, others, diff.files).length) return [];
            const statuses = (await this.setups.statuses?.(env.organizationId, others.map((o) => o.environmentId))) ?? [];
            const active = new Set(statuses.filter((s) => s.state === 'active').map((s) => s.environmentId));
            return filesOfOtherEnvironments(scope, others.filter((o) => active.has(o.environmentId)), diff.files);
        } catch (error) {
            this.logger.warn({
                message: "Runtime: the repository's other environments could not be read; the Run counts every changed file as its own",
                context: RuntimeOtherEnvironmentsFiles.name,
                error: error as Error,
                metadata: { organizationId: env.organizationId, environmentId: env.environmentId },
            });
            return [];
        }
    }
}

const forksOf = (e: ProductEnvironment) => e.forkPullRequests ?? DEFAULT_FORK_PULL_REQUEST_POLICY;

const nameOf = (e: ProductEnvironment) => clipChars(e.name?.replace(/\s+/g, ' ').trim() || e.repositoryName, OTHER_ENVIRONMENT_NAME_MAX);
