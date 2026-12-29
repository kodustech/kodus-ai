import { Inject, Injectable } from '@nestjs/common';

import { createLogger } from '@libs/core/log/logger';
import { OTHER_ENVIRONMENT_NAME_MAX, type FileOfOtherEnvironment } from '@libs/runtime/contracts/other-environments';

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
 * names them as that environment's and does not count them as its own untested changes. Only an environment that is
 * set up counts: one still in setup tests nothing, so its files stay with this Run.
 */
@Injectable()
export class RuntimeOtherEnvironmentsFiles {
    private readonly logger = createLogger(RuntimeOtherEnvironmentsFiles.name);

    constructor(
        @Inject(RUNTIME_PRODUCT_ENVIRONMENT_STORE)
        private readonly environments: Pick<ProductEnvironmentStore, 'listByRepository'>,
        @Inject(RUNTIME_ENVIRONMENT_SETUP_READER)
        private readonly setups: Pick<RuntimeEnvironmentSetupReader, 'get'>,
    ) {}

    /** Nothing when a read fails: the Run then counts every file as its own, as it did before. */
    async of(env: Pick<ProductEnvironment, 'environmentId' | 'organizationId' | 'repositoryId'>, diff: PullRequestDiff): Promise<FileOfOtherEnvironment[]> {
        try {
            const all = (await this.environments.listByRepository?.(env.organizationId, env.repositoryId)) ?? [];
            const scope = scopeOf(all.find((e) => e.environmentId === env.environmentId)?.scope);
            if (!scope) return [];
            const others = all.filter((e) => e.environmentId !== env.environmentId).map((e) => ({ environmentId: e.environmentId, name: nameOf(e), scope: scopeOf(e.scope) }));
            // Most PRs stay inside one environment: the setups are read only when a file is another's.
            if (!filesOfOtherEnvironments(scope, others, diff.files).length) return [];
            const setups = await Promise.all(others.map((o) => this.setups.get(env.organizationId, o.environmentId)));
            return filesOfOtherEnvironments(scope, others.filter((_o, i) => setups[i]?.state === 'active'), diff.files);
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

const nameOf = (e: ProductEnvironment) => (e.name?.replace(/\s+/g, ' ').trim() || e.repositoryName).slice(0, OTHER_ENVIRONMENT_NAME_MAX);
