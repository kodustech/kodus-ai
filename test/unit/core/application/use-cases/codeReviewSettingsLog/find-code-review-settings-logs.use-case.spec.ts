import { Test, TestingModule } from '@nestjs/testing';
import { REQUEST } from '@nestjs/core';

import {
    ActionType,
    ConfigLevel,
} from '@/config/types/general/codeReviewSettingsLog.type';
import { FindCodeReviewSettingsLogsUseCase } from '@/ee/codeReviewSettingsLog/application/use-cases/find-code-review-settings-logs.use-case';
import {
    ICodeReviewSettingsLogService,
    CODE_REVIEW_SETTINGS_LOG_SERVICE_TOKEN,
} from '@/ee/codeReviewSettingsLog/domain/contracts/codeReviewSettingsLog.service.contract';
import { CodeReviewSettingsLogFiltersDto } from '@/core/infrastructure/http/dtos/code-review-settings-log-filters.dto';
import { AuthorizationService } from '@/core/infrastructure/adapters/services/permissions/authorization.service';

describe('FindCodeReviewSettingsLogsUseCase', () => {
    let useCase: FindCodeReviewSettingsLogsUseCase;
    let mockService: jest.Mocked<ICodeReviewSettingsLogService>;
    let getRepositoryScope: jest.Mock;

    const lastFilter = () => mockService.findPage.mock.calls.at(-1)?.[0];
    const inScope = { $and: [{ 'repository.id': { $in: ['repo-123'] } }] };

    const mockLogEntity = {
        uuid: 'test-uuid',
        organizationId: 'org-123',
        teamId: 'team-123',
        action: ActionType.CREATE,
        userInfo: {
            userId: 'user-123',
            userEmail: 'test@example.com',
        },
        configLevel: ConfigLevel.MAIN,
        repository: {
            id: 'repo-123',
            name: 'test-repo',
        },
        changedData: [],
        toObject: jest.fn().mockReturnValue({
            uuid: 'test-uuid',
            organizationId: 'org-123',
            teamId: 'team-123',
            action: ActionType.CREATE,
            userInfo: {
                userId: 'user-123',
                userEmail: 'test@example.com',
            },
            configLevel: ConfigLevel.MAIN,
            repository: {
                id: 'repo-123',
                name: 'test-repo',
            },
            changedData: [],
            createdAt: new Date(),
        }),
    } as any;

    beforeEach(async () => {
        const mockServiceProvider = {
            provide: CODE_REVIEW_SETTINGS_LOG_SERVICE_TOKEN,
            useValue: {
                findPage: jest.fn().mockResolvedValue({ logs: [], total: 0 }),
            },
        };

        const mockAuthorizationService = {
            provide: AuthorizationService,
            useValue: {
                ensure: jest.fn(),
                getRepositoryScope: jest.fn().mockResolvedValue(['repo-123']),
            },
        };

        const mockRequest = {
            provide: REQUEST,
            useValue: {
                user: {
                    organization: {
                        uuid: 'org-123',
                    },
                },
            },
        };

        const module: TestingModule = await Test.createTestingModule({
            providers: [
                FindCodeReviewSettingsLogsUseCase,
                mockServiceProvider,
                mockAuthorizationService,
                mockRequest,
            ],
        }).compile();

        useCase = module.get<FindCodeReviewSettingsLogsUseCase>(
            FindCodeReviewSettingsLogsUseCase,
        );
        mockService = module.get(CODE_REVIEW_SETTINGS_LOG_SERVICE_TOKEN);
        getRepositoryScope = module.get(AuthorizationService)
            .getRepositoryScope as any;
    });

    it('should return logs with pagination', async () => {
        const filters: CodeReviewSettingsLogFiltersDto = {
            page: 1,
            limit: 10,
        };

        const mockLogs = [mockLogEntity, mockLogEntity];
        mockService.findPage.mockResolvedValue({
            logs: mockLogs,
            total: 2,
        });

        const result = await useCase.execute(filters);

        expect(lastFilter()).toEqual({
            ...inScope,
            organizationId: 'org-123',
        });
        expect(result.logs).toHaveLength(2);
        expect(result.total).toBe(2);
        expect(result.page).toBe(1);
        expect(result.limit).toBe(10);
        expect(result.totalPages).toBe(1);
    });

    it('should apply filters correctly', async () => {
        const filters: CodeReviewSettingsLogFiltersDto = {
            teamId: 'team-123',
            action: ActionType.CREATE,
            configLevel: ConfigLevel.MAIN,
            userId: 'user-123',
            userEmail: 'test@example.com',
            repositoryId: 'repo-123',
        };

        await useCase.execute(filters);

        expect(lastFilter()).toEqual({
            ...inScope,
            'organizationId': 'org-123',
            'teamId': 'team-123',
            'action': ActionType.CREATE,
            'configLevel': ConfigLevel.MAIN,
            'userInfo.userId': 'user-123',
            'userInfo.userEmail': 'test@example.com',
            'repository.id': 'repo-123',
        });
    });

    it('should apply date filters correctly', async () => {
        const startDate = new Date('2024-01-01');
        const endDate = new Date('2024-12-31');

        const filters: CodeReviewSettingsLogFiltersDto = {
            startDate,
            endDate,
        };

        await useCase.execute(filters);

        expect(lastFilter()).toEqual({
            ...inScope,
            organizationId: 'org-123',
            createdAt: {
                $gte: startDate,
                $lte: endDate,
            },
        });
    });

    it('asks for the requested page and answers the total of the query', async () => {
        mockService.findPage.mockResolvedValue({
            logs: [mockLogEntity],
            total: 250,
        });

        const result = await useCase.execute({ page: 3 });

        expect(mockService.findPage).toHaveBeenCalledWith(expect.anything(), {
            skip: 200,
            limit: 100,
        });
        expect(result).toEqual({
            logs: [mockLogEntity],
            total: 250,
            page: 3,
            limit: 100,
            totalPages: 3,
        });
    });

    it('searches the typed text literally', async () => {
        getRepositoryScope.mockResolvedValue(null);

        await useCase.execute({ search: 'a.b*(c)+' });

        const contains = { $regex: 'a\\.b\\*\\(c\\)\\+', $options: 'i' };
        expect(lastFilter()).toEqual({
            organizationId: 'org-123',
            $and: [
                {
                    $or: [
                        { 'userInfo.userEmail': contains },
                        { 'changedData.description': contains },
                        { 'changedData.actionDescription': contains },
                    ],
                },
            ],
        });
    });

    it('does not restrict a user with access to every repository', async () => {
        getRepositoryScope.mockResolvedValue(null);

        await useCase.execute({});

        expect(lastFilter()).toEqual({ organizationId: 'org-123' });
    });
});
