/**
 * #2952: who may dismiss Kody's findings holds for a whole repository. A
 * directory's stored settings and its own kodus-config.yml never change the
 * list, while the repository's file does when it overrides the web settings.
 */
import CodeBaseConfigService from '@libs/ee/codeBase/codeBaseConfig.service';

/** What invalid review settings record for a `riskCriteria` that is not a list. */
const INVALID_RISK_CRITERIA = `Risk or approval settings are invalid: ${JSON.stringify(
    [
        {
            expected: 'array',
            code: 'invalid_type',
            path: [],
            message: 'Invalid input: expected array, received string',
        },
    ],
    null,
    2,
)}`;

function service(files: Record<string, string | null> = {}) {
    const svc = Object.create(CodeBaseConfigService.prototype) as any;
    svc.DEFAULT_CONFIG = {
        automatedReviewActive: true,
        kodusConfigFileOverridesWebPreferences: false,
        ignorePaths: [],
        findingDismissal: { users: [], teams: [] },
    };
    svc.logger = { warn: jest.fn(), log: jest.fn(), error: jest.fn() };
    svc.codeManagementService = {
        getTypeIntegration: jest.fn(async () => 'github'),
    };
    svc.getConfigurationFile = jest.fn(
        async (_org, _repo, _branch, _path, directoryId?: string) =>
            files[directoryId ?? 'root'] ?? null,
    );
    return svc as CodeBaseConfigService;
}

const parameter = (
    repositoryConfigs: Record<string, unknown>,
    directoryConfigs: Record<string, unknown>,
    globalConfigs: Record<string, unknown> = {
        findingDismissal: { users: ['1'], teams: [] },
    },
) =>
    ({
        id: 'global',
        name: 'Global',
        isSelected: true,
        configs: globalConfigs,
        repositories: [
            {
                id: 'repo-1',
                name: 'greenhouse',
                isSelected: true,
                configs: repositoryConfigs,
                directories: [
                    {
                        id: 'dir-1',
                        name: 'zones',
                        path: '/apps/zones',
                        isSelected: true,
                        configs: directoryConfigs,
                    },
                ],
            },
        ],
    }) as any;

const merge = (
    svc: CodeBaseConfigService,
    repositoryConfigs: Record<string, unknown>,
    directoryConfigs: Record<string, unknown>,
    globalConfigs?: Record<string, unknown>,
) =>
    svc.getMergedCodeReviewConfigs(
        { organizationId: 'org-1', teamId: 'team-1' },
        { id: 'repo-1', name: 'greenhouse' },
        parameter(repositoryConfigs, directoryConfigs, globalConfigs),
        'main',
        [{ filename: 'apps/zones/drip.ts' } as any],
    );

describe('findingDismissal resolves at repository scope', () => {
    it("takes the repository's list over the workspace's", async () => {
        const config = await merge(
            service(),
            { findingDismissal: { users: ['2'], teams: [] } },
            {},
        );
        expect(config.findingDismissal).toEqual({ users: ['2'], teams: [] });
    });

    it("ignores a directory's stored list", async () => {
        const config = await merge(
            service(),
            {},
            { findingDismissal: { users: ['3'], teams: [] } },
        );
        expect(config.findingDismissal).toEqual({ users: ['1'], teams: [] });
    });

    it("ignores a directory's kodus-config.yml, and honours the repository's", async () => {
        const svc = service({
            'root': 'findingDismissal:\n  users: ["4"]\n',
            'dir-1': 'findingDismissal:\n  users: ["5"]\n',
        });
        const config = await merge(
            svc,
            { kodusConfigFileOverridesWebPreferences: true },
            { kodusConfigFileOverridesWebPreferences: true },
        );
        expect(config.findingDismissal?.users).toEqual(['4']);
    });

    it('holds approval on an invalid list in kodus-config.yml, keeping the stored list', async () => {
        const svc = service({
            root: 'findingDismissal:\n  users: [""]\n',
        });
        const config = await merge(
            svc,
            { kodusConfigFileOverridesWebPreferences: true },
            {},
        );
        expect(config.reviewSettingsError).toBe(
            'Invalid code review settings in kodus-config.yml: /findingDismissal',
        );
        expect(config.findingDismissal).toEqual({ users: ['1'], teams: [] });
        expect(config.findingDismissalUnreadable).toBe(true);
    });

    it('marks a list dropped with invalid review settings as unreadable', async () => {
        const config = await merge(service(), { riskCriteria: 'invalid' }, {});
        expect(config.reviewSettingsError).toBe(INVALID_RISK_CRITERIA);
        expect(config.findingDismissalUnreadable).toBe(true);
    });

    it('leaves a repository that lists nobody as it was when other review settings are invalid', async () => {
        const config = await merge(
            service(),
            { riskCriteria: 'invalid' },
            {},
            {},
        );
        expect(config.reviewSettingsError).toBe(INVALID_RISK_CRITERIA);
        expect(config.findingDismissalUnreadable).toBeUndefined();
        expect(config.findingDismissal).toEqual({ users: [], teams: [] });
    });

    it('takes no unreadable mark from a directory', async () => {
        const svc = service({
            'dir-1': 'findingDismissal:\n  users: [""]\n',
        });
        const config = await merge(
            svc,
            {},
            { kodusConfigFileOverridesWebPreferences: true },
            {},
        );
        expect(config.findingDismissalUnreadable).toBeUndefined();
    });

    it('holds approval on teams in kodus-config.yml where the provider cannot check them', async () => {
        const svc = service({
            root: 'findingDismissal:\n  teams: ["leads"]\n',
        });
        (svc as any).codeManagementService.getTypeIntegration = jest.fn(
            async () => 'bitbucket',
        );
        const config = await merge(
            svc,
            { kodusConfigFileOverridesWebPreferences: true },
            {},
        );
        expect(config.reviewSettingsError).toBe(
            'Team entries are unavailable on this provider. List people instead.',
        );
    });
});
