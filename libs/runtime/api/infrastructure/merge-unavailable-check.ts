import { Inject, Injectable } from '@nestjs/common';
import { CheckConclusion, CheckStatus } from '@libs/core/infrastructure/pipeline/interfaces/checks-adapter.interface';
import { GithubChecksService } from '@libs/platform/infrastructure/adapters/services/github/github-checks.service';
import { KODY_RUNTIME_E2E_CHECK_NAME } from '@libs/runtime-publish/domain/render-suite-check';
import { RUNTIME_ORG_REPOSITORIES, type ProductEnvironment, type RuntimeOrgRepositories } from '../domain/ports';

/** No suite run exists to publish when GitHub cannot produce a checkout. */
@Injectable()
export class MergeUnavailableCheck {
    constructor(
        @Inject(RUNTIME_ORG_REPOSITORIES) private readonly catalog: RuntimeOrgRepositories,
        @Inject(GithubChecksService) private readonly checks: Pick<GithubChecksService,
            'isChecksApiAvailable' | 'createCommitStatus' | 'findCheckRun' | 'createCheckRun' | 'updateCheckRun'>,
    ) {}

    async publish(env: ProductEnvironment, headSha: string): Promise<void> {
        const { organizationId, teamId } = env;
        const catalog = await this.catalog.list(organizationId);
        const matches = catalog.repositories.filter(r => r.repositoryId === env.repositoryId);
        const repo = matches[0];
        if (catalog.teamId !== teamId || matches.length !== 1 || !repo.github || !repo.integrationId) {
            throw new Error('Cannot identify a unique GitHub connection for the merge check');
        }
        const [owner, name] = repo.repositoryName.split('/');
        if (!owner || !name) throw new Error('Missing GitHub repository owner or name');
        const organizationAndTeamData = { organizationId, teamId, integrationId: repo.integrationId };
        const target = { organizationAndTeamData, repository: { owner, name } };
        const output = {
            title: 'E2E could not run because the merge commit is unavailable',
            summary: 'Resolve any merge conflicts and trigger the suite again. No tests ran.',
        };
        const completed = { status: CheckStatus.COMPLETED, conclusion: CheckConclusion.FAILURE };
        if (!await this.checks.isChecksApiAvailable(organizationAndTeamData)) {
            const result = await this.checks.createCommitStatus({
                ...target, ...completed, sha: headSha, context: KODY_RUNTIME_E2E_CHECK_NAME, description: output.title,
            });
            if (result !== 'posted') throw new Error('Could not publish merge status: ' + result);
            return;
        }
        const check = { ...target, headSha, name: KODY_RUNTIME_E2E_CHECK_NAME };
        const checkRunId = await this.checks.findCheckRun(check) ??
            await this.checks.createCheckRun({ ...check, status: CheckStatus.IN_PROGRESS, output });
        if (!checkRunId || !await this.checks.updateCheckRun({ ...target, checkRunId, ...completed, output })) {
            throw new Error('Could not publish the unavailable merge check');
        }
    }
}
