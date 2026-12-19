/**
 * Whether a skip may be told on the PR, read the way the review resolves its
 * settings (#2089): global, repository, kodus-config.yml and directory. It is
 * read before the review loads its config, so it must not write anything, and
 * a provider failure on the file must not read as "no file".
 */
import CodeBaseConfigService from '@libs/ee/codeBase/codeBaseConfig.service';
import { KodusConfigFileReadError } from '@libs/code-review/domain/contracts/CodeBaseConfigService.contract';

const httpError = (status: number) =>
    Object.assign(new Error(`HTTP ${status}`), { status });

const parameter = (repoConfigs: object, directories?: object[]) => ({
    configValue: {
        id: 'global',
        name: 'Global',
        isSelected: true,
        configs: { showStatusFeedback: true, automatedReviewActive: true },
        repositories: [
            {
                id: 'repo-1',
                name: 'hive-inventory',
                isSelected: true,
                configs: repoConfigs,
                directories,
            },
        ],
    },
});

function service(options: {
    stored?: object | null;
    file?: string | null;
    read?: jest.Mock;
    defaultBranch?: jest.Mock;
}) {
    const svc = Object.create(CodeBaseConfigService.prototype) as any;
    svc.logger = { warn: jest.fn(), error: jest.fn() };
    svc.DEFAULT_CONFIG = {
        showStatusFeedback: true,
        automatedReviewActive: true,
        kodusConfigFileOverridesWebPreferences: false,
        approvalPolicies: [],
        riskAssessmentActive: false,
        riskCriteria: [],
        riskReviewRouting: { noRisk: 'balanced', riskFound: 'heavy' },
        pullRequestApprovalActive: false,
        approvalRiskActive: false,
        approvalLabels: [],
        approvalAuthors: [],
        approvalRiskInstructions: '',
    };
    svc.parametersService = {
        findOne: jest.fn().mockResolvedValue(options.stored ?? null),
        createOrUpdateConfig: jest.fn(),
    };
    svc.ensureDefaultCodeReviewConfig = jest.fn();
    svc.kodyRulesService = { syncRulesWithPlanLimit: jest.fn() };
    svc.permissionValidationService = { shouldLimitResources: jest.fn() };
    svc.codeManagementService = {
        getTypeIntegration: jest.fn(async () => 'github'),
        getDefaultBranch:
            options.defaultBranch ?? jest.fn().mockResolvedValue('main'),
        getRepositoryContentFile:
            options.read ??
            jest.fn(async () =>
                options.file == null
                    ? null
                    : { data: { content: options.file } },
            ),
    };
    return svc;
}

const settings = (svc: any, files = [{ filename: 'src/hives.ts' }]) =>
    (svc as CodeBaseConfigService).getSkipFeedbackSettings(
        { organizationId: 'org-1', teamId: 'team-1' },
        { id: 'repo-1', name: 'hive-inventory' },
        files,
    );

describe('CodeBaseConfigService.getSkipFeedbackSettings', () => {
    it('applies kodus-config.yml when the repository prefers it', async () => {
        const svc = service({
            stored: parameter({ kodusConfigFileOverridesWebPreferences: true }),
            file: 'showStatusFeedback: false\n',
        });

        await expect(settings(svc)).resolves.toEqual({
            showStatusFeedback: false,
            automatedReviewActive: true,
        });
    });

    it('applies the directory the PR touches', async () => {
        const svc = service({
            stored: parameter({}, [
                {
                    id: 'dir',
                    name: 'Source',
                    isSelected: true,
                    folders: [{ id: 'src', name: 'src', path: 'src' }],
                    configs: { showStatusFeedback: false },
                },
            ]),
        });

        await expect(settings(svc)).resolves.toEqual({
            showStatusFeedback: false,
            automatedReviewActive: true,
        });
    });

    it('applies automated review off for the repository', async () => {
        const svc = service({
            stored: parameter({ automatedReviewActive: false }),
        });

        await expect(settings(svc)).resolves.toEqual({
            showStatusFeedback: true,
            automatedReviewActive: false,
        });
    });

    it('throws a read error when the provider fails on the file, instead of reading no file', async () => {
        const svc = service({
            stored: parameter({ kodusConfigFileOverridesWebPreferences: true }),
            read: jest.fn().mockRejectedValue(httpError(502)),
        });

        await expect(settings(svc)).rejects.toBeInstanceOf(
            KodusConfigFileReadError,
        );
    });

    it('throws a read error when the default branch lookup fails', async () => {
        const defaultBranch = jest.fn().mockRejectedValue(httpError(503));
        const svc = service({
            stored: parameter({ kodusConfigFileOverridesWebPreferences: true }),
            defaultBranch,
        });

        await expect(settings(svc)).rejects.toBeInstanceOf(
            KodusConfigFileReadError,
        );
        expect(defaultBranch).toHaveBeenCalledWith(
            expect.objectContaining({ strict: true }),
        );
    });

    it('does not ask the provider anything when no file applies', async () => {
        const svc = service({ stored: parameter({}) });

        await settings(svc);

        expect(
            svc.codeManagementService.getDefaultBranch,
        ).not.toHaveBeenCalled();
        expect(
            svc.codeManagementService.getRepositoryContentFile,
        ).not.toHaveBeenCalled();
    });

    it('uses the defaults without writing when the team has no stored config', async () => {
        const svc = service({ stored: null });

        await expect(settings(svc)).resolves.toEqual({
            showStatusFeedback: true,
            automatedReviewActive: true,
        });
        expect(svc.ensureDefaultCodeReviewConfig).not.toHaveBeenCalled();
        expect(
            svc.parametersService.createOrUpdateConfig,
        ).not.toHaveBeenCalled();
        expect(
            svc.kodyRulesService.syncRulesWithPlanLimit,
        ).not.toHaveBeenCalled();
    });
});
