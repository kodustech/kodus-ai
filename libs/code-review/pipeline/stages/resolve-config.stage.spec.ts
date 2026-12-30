import { StageMessageHelper } from '@libs/core/infrastructure/pipeline/utils/stage-message.helper';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import { PullRequestChangesUnreadableError } from '@libs/code-review/domain/errors/pull-request-changes-unreadable.error';
import { Test, TestingModule } from '@nestjs/testing';
import { ModuleRef } from '@nestjs/core';

import { ResolveConfigStage } from './resolve-config.stage';
import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';
import { CODE_BASE_CONFIG_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';
import { PULL_REQUEST_MANAGER_SERVICE_TOKEN } from '@libs/code-review/domain/contracts/PullRequestManagerService.contract';
import { PULL_REQUEST_MESSAGES_SERVICE_TOKEN } from '@libs/code-review/domain/pullRequestMessages/contracts/pullRequestMessages.service.contract';
import { PARAMETERS_SERVICE_TOKEN } from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { ParametersKey } from '@libs/core/domain/enums';
import {
    AutomationMessage,
    AutomationStatus,
} from '@libs/automation/domain/automation/enum/automation-status';
import { ConfigLevel } from '@libs/core/infrastructure/config/types/general/pullRequestMessages.type';
import { CodeHostCredentialAlertService } from '@libs/code-review/infrastructure/adapters/services/code-host-credential-alert.service';
import { PlatformType } from '@libs/core/domain/enums';

/**
 * Input-contract spec for ResolveConfigStage — the stage that resolves the
 * codeReviewConfig the downstream LLM review actually runs on. Guards the
 * data each dependency call REQUIRES (org / repo / PR / baseCommit threaded),
 * the fail-safe SKIP paths (never throw), and that the config feeding the
 * review is derived from the right inputs. Mocks every collaborator — no
 * network, no LLM.
 */
describe('ResolveConfigStage — input contract', () => {
    let stage: ResolveConfigStage;
    let codeBaseConfig: { getConfig: jest.Mock };
    let prManager: { getChangedFilesMetadata: jest.Mock };
    let prMessages: { findOne: jest.Mock };
    let parameters: { findByKey: jest.Mock };
    let moduleRef: { resolve: jest.Mock };
    let credentialAlert: { report: jest.Mock };

    const ORG = { organizationId: 'org-1', teamId: 'team-1' };
    const REPO = { id: 'repo-1', name: 'tiny-url' };
    const PR = { number: 42 };
    const FILES = [{ filename: 'a.ts' }];

    const buildContext = (
        overrides: Partial<CodeReviewPipelineContext> = {},
    ): CodeReviewPipelineContext =>
        ({
            organizationAndTeamData: ORG,
            repository: REPO,
            pullRequest: PR,
            ...overrides,
        }) as unknown as CodeReviewPipelineContext;

    beforeEach(async () => {
        codeBaseConfig = {
            getConfig: jest.fn().mockResolvedValue({ id: 'cfg' }),
        };
        prManager = {
            getChangedFilesMetadata: jest.fn().mockResolvedValue(FILES),
        };
        prMessages = { findOne: jest.fn().mockResolvedValue(null) };
        parameters = { findByKey: jest.fn().mockResolvedValue(null) };
        moduleRef = { resolve: jest.fn() };
        credentialAlert = { report: jest.fn().mockResolvedValue(undefined) };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                ResolveConfigStage,
                {
                    provide: CODE_BASE_CONFIG_SERVICE_TOKEN,
                    useValue: codeBaseConfig,
                },
                {
                    provide: PULL_REQUEST_MANAGER_SERVICE_TOKEN,
                    useValue: prManager,
                },
                {
                    provide: PULL_REQUEST_MESSAGES_SERVICE_TOKEN,
                    useValue: prMessages,
                },
                { provide: PARAMETERS_SERVICE_TOKEN, useValue: parameters },
                { provide: ModuleRef, useValue: moduleRef },
                {
                    provide: CodeHostCredentialAlertService,
                    useValue: credentialAlert,
                },
            ],
        }).compile();

        stage = module.get(ResolveConfigStage);
    });

    it('skips with an unreadable-changes reason when the PR changes cannot be read, instead of blaming the config', async () => {
        prManager.getChangedFilesMetadata.mockRejectedValue(
            new PullRequestChangesUnreadableError(42, 'sha-prev'),
        );
        const context = buildContext({
            lastExecution: { lastAnalyzedCommit: 'sha-prev' },
        } as any);

        const result = await stage.execute(context);

        // A thrown error would be recorded and then overwritten by the next
        // stage's own skip, so the reason is set here.
        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);
        expect(result.statusInfo.message).toBe(
            StageMessageHelper.skippedWithReason(
                PipelineReasons.FILES.UNREADABLE,
                'Could not read the changes of PR#42: neither the diff since sha-prev nor the whole PR was readable',
            ),
        );
        expect(codeBaseConfig.getConfig).not.toHaveBeenCalled();
    });

    it('skips as provider rate-limited when the diff read hits a 429, instead of blaming the config', async () => {
        prManager.getChangedFilesMetadata.mockRejectedValue({
            status: 429,
            message: 'Too Many Requests',
        });
        const context = buildContext({
            lastExecution: { lastAnalyzedCommit: 'sha-prev' },
        } as any);

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);
        expect(result.statusInfo.message).toBe(
            StageMessageHelper.skippedWithReason(
                PipelineReasons.COMMITS.PROVIDER_RATE_LIMITED,
                'Provider rate-limited the diff fetch (HTTP 429)',
            ),
        );
        expect(codeBaseConfig.getConfig).not.toHaveBeenCalled();
    });

    it('skips with the credential reason when the host refuses a read, instead of blaming the config (#2107)', async () => {
        prManager.getChangedFilesMetadata.mockRejectedValue(
            Object.assign(new Error('Bad credentials'), {
                status: 401,
                request: {},
            }),
        );
        const context = buildContext({
            platformType: PlatformType.GITHUB,
        } as any);

        const result = await stage.execute(context);

        expect(result.statusInfo.status).toBe(AutomationStatus.SKIPPED);
        expect(result.statusInfo.message).toBe(
            StageMessageHelper.skippedWithReason(
                PipelineReasons.CODE_HOST.CREDENTIAL_REJECTED,
                'GitHub answered HTTP 401 to a read of the pull request',
            ),
        );
        expect(result.statusInfo.message).not.toBe(
            AutomationMessage.FAILED_RESOLVE_CONFIG,
        );
        expect(codeBaseConfig.getConfig).not.toHaveBeenCalled();
        expect(credentialAlert.report).toHaveBeenCalledWith({
            organizationAndTeamData: ORG,
            platformType: PlatformType.GITHUB,
            status: 401,
            repository: { id: 'repo-1', name: 'tiny-url' },
            prNumber: 42,
            stage: 'ResolveConfigStage',
        });
    });

    it('threads org + repo + PR into getChangedFilesMetadata with the last analyzed commit as base, and builds the config from those files', async () => {
        const context = buildContext({
            lastExecution: {
                lastAnalyzedCommit: 'sha-prev',
                reviewedBaseBranch: 'develop',
                reviewedBaseSha: 'base-at-review',
            },
        } as any);

        const result = await stage.execute(context);

        expect(prManager.getChangedFilesMetadata).toHaveBeenCalledWith(
            ORG,
            REPO,
            PR,
            'sha-prev',
            { branch: 'develop', sha: 'base-at-review' },
        );
        // The config the LLM review runs on is built from the resolved inputs.
        expect(codeBaseConfig.getConfig).toHaveBeenCalledWith(ORG, REPO, FILES);
        expect(result.codeReviewConfig).toEqual({ id: 'cfg' });
        expect(result.preliminaryFiles).toBe(FILES);
    });

    it('continues incremental review with risk unavailable when the extra full-diff read is rate limited', async () => {
        prManager.getChangedFilesMetadata
            .mockResolvedValueOnce(FILES)
            .mockRejectedValueOnce({ status: 429 });
        const result = await stage.execute(
            buildContext({
                lastExecution: { lastAnalyzedCommit: 'previous' },
            } as any),
        );
        expect(result.statusInfo?.status).not.toBe(AutomationStatus.SKIPPED);
        expect(result.riskConfigurationUnavailable).toBe(true);
        expect(result.codeReviewConfig.riskAssessmentActive).toBe(true);
        expect(result.preliminaryFiles).toEqual(FILES);
    });

    it('forceFullRerun drops the base commit (re-reads the whole PR)', async () => {
        const context = buildContext({
            lastExecution: { lastAnalyzedCommit: 'sha-prev' },
            pipelineMetadata: { forceFullRerun: true },
        } as any);

        await stage.execute(context);

        expect(prManager.getChangedFilesMetadata).toHaveBeenCalledWith(
            ORG,
            REPO,
            PR,
            undefined,
            undefined,
        );
    });

    it('after a rebase, reviews only the files the rebase changed (#2037)', async () => {
        const rebased = [{ filename: 'src/edited.ts', patch: '@@' }];
        const context = buildContext({
            rebaseInterdiffFiles: rebased,
        } as any);

        const result = await stage.execute(context);

        expect(prManager.getChangedFilesMetadata).toHaveBeenCalledWith(
            ORG,
            REPO,
            PR,
            undefined,
            undefined,
        );
        expect(codeBaseConfig.getConfig).toHaveBeenCalledWith(
            ORG,
            REPO,
            rebased,
        );
        expect(result.preliminaryFiles).toBe(rebased);
    });

    it('SKIPS (never builds a config) when the PR has no files', async () => {
        prManager.getChangedFilesMetadata.mockResolvedValue([]);

        const result = await stage.execute(buildContext());

        expect(result.statusInfo).toEqual({
            status: AutomationStatus.SKIPPED,
            message: AutomationMessage.NO_FILES_IN_PR,
        });
        expect(codeBaseConfig.getConfig).not.toHaveBeenCalled();
    });

    it('degrades to SKIPPED (never throws) when config resolution fails', async () => {
        codeBaseConfig.getConfig.mockRejectedValue(new Error('boom'));

        const result = await stage.execute(buildContext());

        expect(result.statusInfo).toEqual({
            status: AutomationStatus.SKIPPED,
            message: AutomationMessage.FAILED_RESOLVE_CONFIG,
        });
    });

    it.each([
        [
            'GitHub 401',
            Object.assign(new Error('Bad credentials'), { status: 401 }),
        ],
        [
            'GitLab 401',
            Object.assign(new Error('invalid_token'), {
                cause: { response: { status: 401 } },
            }),
        ],
    ])(
        'SKIPS with a credential message, not a config one, on a %s (#2107)',
        async (_, error) => {
            prManager.getChangedFilesMetadata.mockRejectedValue(error);

            const result = await stage.execute(buildContext());

            expect(result.statusInfo).toEqual({
                status: AutomationStatus.SKIPPED,
                message: AutomationMessage.PROVIDER_CREDENTIAL_REJECTED,
            });
        },
    );

    it('runs the centralized-config sync ONLY when it is enabled', async () => {
        // disabled → no sync resolution
        await stage.execute(buildContext());
        expect(parameters.findByKey).toHaveBeenCalledWith(
            ParametersKey.CENTRALIZED_CONFIG,
            ORG,
        );
        expect(moduleRef.resolve).not.toHaveBeenCalled();

        // enabled → resolves + executes the sync use-case
        const syncExec = jest.fn().mockResolvedValue(undefined);
        parameters.findByKey.mockResolvedValue({
            configValue: { enabled: true },
        });
        moduleRef.resolve.mockResolvedValue({ execute: syncExec });

        await stage.execute(buildContext());
        expect(moduleRef.resolve).toHaveBeenCalled();
        expect(syncExec).toHaveBeenCalledWith({ organizationAndTeamData: ORG });
    });

    it('a failing centralized sync never breaks the stage (falls back to DB config)', async () => {
        parameters.findByKey.mockResolvedValue({
            configValue: { enabled: true },
        });
        moduleRef.resolve.mockRejectedValue(new Error('sync down'));

        const result = await stage.execute(buildContext());

        // still resolves the config despite the sync failure
        expect(codeBaseConfig.getConfig).toHaveBeenCalled();
        expect(result.codeReviewConfig).toEqual({ id: 'cfg' });
    });

    it('resolves PR-message config through the repository→global fallback (scoped by org + repo)', async () => {
        const result = await stage.execute(buildContext());

        // no directory-level config on the incoming context → repository scope first
        expect(prMessages.findOne).toHaveBeenCalledWith({
            organizationId: ORG.organizationId,
            repositoryId: REPO.id,
            configLevel: ConfigLevel.REPOSITORY,
        });
        // repository returned null → falls back to global
        expect(prMessages.findOne).toHaveBeenCalledWith({
            organizationId: ORG.organizationId,
            configLevel: ConfigLevel.GLOBAL,
        });
        expect(result.pullRequestMessagesConfig).toBeNull();
    });
});
