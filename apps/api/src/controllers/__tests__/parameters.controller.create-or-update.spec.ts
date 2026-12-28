import { BadRequestException } from '@nestjs/common';

import { ParametersKey } from '@libs/core/domain/enums';
import { ParametersController } from '../parameters.controller';

const buildController = (
    useCases: {
        createOrUpdateParametersUseCase?: { execute: jest.Mock };
        updateOrCreateCodeReviewParameterUseCase?: { execute: jest.Mock };
    },
    request: any,
) =>
    new ParametersController(
        request,
        useCases.createOrUpdateParametersUseCase as any,
        null as any, // findByKeyParametersUseCase
        useCases.updateOrCreateCodeReviewParameterUseCase as any,
        null as any, // updateCodeReviewParameterRepositoriesUseCase
        null as any, // generateKodusConfigFileUseCase
        null as any, // deleteRepositoryCodeReviewParameterUseCase
        null as any, // previewPrSummaryUseCase
        null as any, // listCodeReviewAutomationLabelsWithStatusUseCase
        null as any, // getDefaultConfigUseCase
        null as any, // getCodeReviewParameterUseCase
        null as any, // getCodeReviewScopesUseCase
        null as any, // centralizedConfigSyncUseCase
        null as any, // centralizedConfigDownloadZipUseCase
        null as any, // centralizedConfigInitUseCase
        null as any, // codeBaseConfigService
        null as any, // connectionAccess
        null as any, // connectionScope
    );

describe('ParametersController › createOrUpdate with code_review_config', () => {
    const request = {
        user: { uuid: 'user-1', organization: { uuid: 'org-1' } },
    };

    const setup = () => {
        const updateOrCreateCodeReviewParameterUseCase = {
            execute: jest.fn().mockResolvedValue(true),
        };
        const controller = buildController(
            { updateOrCreateCodeReviewParameterUseCase },
            request,
        );
        const save = (configValue: unknown) =>
            controller.createOrUpdate({
                key: ParametersKey.CODE_REVIEW_CONFIG,
                configValue,
                organizationAndTeamData: { teamId: 'team-1' },
            });

        return {
            save,
            execute: updateOrCreateCodeReviewParameterUseCase.execute,
        };
    };

    it.each([
        ['"false"', { conversation: { implicitReplies: 'false' } }],
        ['"off"', { conversation: { implicitReplies: 'off' } }],
        ['[false]', { conversation: { implicitReplies: [false] } }],
        ['a string block', { conversation: 'off' }],
        ['an unknown key', { notASetting: true }],
    ])('rejects %s and saves nothing', async (_, configValue) => {
        const { save, execute } = setup();

        await expect(save(configValue)).rejects.toBeInstanceOf(
            BadRequestException,
        );
        expect(execute).not.toHaveBeenCalled();
    });

    it('saves a boolean implicitReplies as a boolean', async () => {
        const { save, execute } = setup();

        await save({ conversation: { implicitReplies: false } });

        expect(execute).toHaveBeenCalledWith(
            expect.objectContaining({
                configValue: { conversation: { implicitReplies: false } },
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
            }),
        );
    });

    it('leaves other keys on the untyped path', async () => {
        const createOrUpdateParametersUseCase = {
            execute: jest.fn().mockResolvedValue(true),
        };
        const controller = buildController(
            { createOrUpdateParametersUseCase },
            request,
        );

        await controller.createOrUpdate({
            key: ParametersKey.LANGUAGE_CONFIG,
            configValue: 'pt-BR',
            organizationAndTeamData: { teamId: 'team-1' },
        });

        expect(createOrUpdateParametersUseCase.execute).toHaveBeenCalledWith(
            ParametersKey.LANGUAGE_CONFIG,
            'pt-BR',
            { organizationId: 'org-1', teamId: 'team-1' },
        );
    });
});

describe('ParametersController › createOrUpdate with a server-written key', () => {
    it('refuses to write where a reset Git connection’s plan goes', async () => {
        const createOrUpdateParametersUseCase = {
            execute: jest.fn().mockResolvedValue(true),
        };
        const controller = buildController(
            { createOrUpdateParametersUseCase },
            { user: { uuid: 'user-1', organization: { uuid: 'org-1' } } },
        );

        await expect(
            controller.createOrUpdate({
                key: ParametersKey.GIT_CONNECTION_PLAN_RESERVATION,
                configValue: { connectionId: 'gh-a', expiresAt: '2099-01-01' },
                organizationAndTeamData: { teamId: 'team-1' },
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(createOrUpdateParametersUseCase.execute).not.toHaveBeenCalled();
    });
});

describe('ParametersController › a write that names no team', () => {
    const request = {
        user: { uuid: 'user-1', organization: { uuid: 'org-1' } },
    };
    const useCase = () => ({ execute: jest.fn().mockResolvedValue(true) });

    const setup = () => {
        const mocks = {
            createOrUpdate: useCase(),
            codeReview: useCase(),
            repositories: useCase(),
            sync: useCase(),
            init: useCase(),
            workspaceConfigScope: jest.fn(async (x: unknown) => x),
        };
        const controller = new ParametersController(
            request as any,
            mocks.createOrUpdate as any,
            null as any,
            mocks.codeReview as any,
            mocks.repositories as any,
            null as any,
            null as any,
            null as any,
            null as any,
            null as any,
            null as any,
            null as any,
            mocks.sync as any,
            null as any,
            mocks.init as any,
            null as any,
            null as any,
            { workspaceConfigScope: mocks.workspaceConfigScope } as any,
        );
        return { controller, mocks };
    };

    const NO_TEAM: Array<[string, unknown]> = [
        ['absent', undefined],
        ['null', null],
        ['empty', ''],
        ['blank', '   '],
        ['not a string', ['team-1']],
    ];

    describe.each(NO_TEAM)('team %s', (_label, teamId) => {
        it.each([
            ParametersKey.CENTRALIZED_CONFIG,
            ParametersKey.LANGUAGE_CONFIG,
            ParametersKey.CODE_REVIEW_CONFIG,
        ])(
            'create-or-update of %s is refused and saves nothing',
            async (key) => {
                const { controller, mocks } = setup();

                await expect(
                    controller.createOrUpdate({
                        key,
                        configValue: { enabled: false },
                        organizationAndTeamData: { teamId } as any,
                    }),
                ).rejects.toBeInstanceOf(BadRequestException);
                expect(mocks.createOrUpdate.execute).not.toHaveBeenCalled();
                expect(mocks.codeReview.execute).not.toHaveBeenCalled();
            },
        );

        it('the repository recalculation is refused', async () => {
            const { controller, mocks } = setup();

            await expect(
                controller.UpdateCodeReviewParameterRepositories({
                    organizationAndTeamData: { teamId },
                } as any),
            ).rejects.toBeInstanceOf(BadRequestException);
            expect(mocks.repositories.execute).not.toHaveBeenCalled();
        });

        it('the centralized config sync and its first setup are refused', async () => {
            const { controller, mocks } = setup();

            await expect(
                controller.syncCentralizedConfig({ teamId } as any),
            ).rejects.toBeInstanceOf(BadRequestException);
            await expect(
                controller.initializeCentralizedConfig({
                    teamId,
                    repository: { id: '1', name: 'config' },
                    syncOption: 'manual',
                } as any),
            ).rejects.toBeInstanceOf(BadRequestException);
            expect(mocks.sync.execute).not.toHaveBeenCalled();
            expect(mocks.init.execute).not.toHaveBeenCalled();
            expect(mocks.workspaceConfigScope).not.toHaveBeenCalled();
        });
    });

    it('a body with no organizationAndTeamData at all is refused, not a crash', async () => {
        const { controller, mocks } = setup();

        await expect(
            controller.createOrUpdate({
                key: ParametersKey.CENTRALIZED_CONFIG,
                configValue: { enabled: false },
            } as any),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(mocks.createOrUpdate.execute).not.toHaveBeenCalled();
    });

    it('a write that names its team goes through', async () => {
        const { controller, mocks } = setup();

        await controller.createOrUpdate({
            key: ParametersKey.LANGUAGE_CONFIG,
            configValue: 'en-US',
            organizationAndTeamData: { teamId: 'team-1' },
        });

        expect(mocks.createOrUpdate.execute).toHaveBeenCalledWith(
            ParametersKey.LANGUAGE_CONFIG,
            'en-US',
            { organizationId: 'org-1', teamId: 'team-1' },
        );
    });
});
