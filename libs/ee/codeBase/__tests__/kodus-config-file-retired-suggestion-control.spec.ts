/**
 * A repository's kodus-config.yml written before groupingMode, limitationType,
 * maxSuggestions and severityLimits were retired still loads: the file is not
 * validated against the schema at review time, so the stale keys ride along
 * unread and the severity threshold from the file still applies.
 */
import CodeBaseConfigService from '@libs/ee/codeBase/codeBaseConfig.service';

const FILE = `version: 1.2
suggestionControl:
  groupingMode: smart
  limitationType: pr
  maxSuggestions: 3
  severityLimits:
    low: 0
    medium: 0
    high: 2
    critical: 0
  severityLevelFilter: high
runOnDraft: false
`;

function service(fileContent: string) {
    const svc = Object.create(CodeBaseConfigService.prototype) as any;
    svc.logger = { warn: jest.fn() };
    svc.DEFAULT_CONFIG = {
        runOnDraft: true,
        kodusConfigFileOverridesWebPreferences: false,
        suggestionControl: {
            severityLevelFilter: 'medium',
            applyFiltersToKodyRules: false,
        },
    };
    svc.codeManagementService = {
        getTypeIntegration: jest.fn(async () => 'github'),
        getRepositoryContentFile: jest.fn(async () => ({
            data: { content: fileContent },
        })),
    };
    return svc as CodeBaseConfigService;
}

describe('kodus-config.yml that still carries retired suggestionControl keys', () => {
    it('loads without error', async () => {
        const file = await service(FILE).getKodusConfigFile({
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repository: { id: 'repo-1', name: 'hive-inventory' },
            defaultBranch: 'main',
        });

        expect(file).toEqual(
            expect.objectContaining({
                runOnDraft: false,
                suggestionControl: expect.objectContaining({
                    severityLevelFilter: 'high',
                }),
            }),
        );
    });

    it('feeds the review its severity threshold', async () => {
        const merged = await service(FILE).getMergedCodeReviewConfigs(
            { organizationId: 'org-1', teamId: 'team-1' },
            { id: 'repo-1', name: 'hive-inventory' },
            {
                id: 'global',
                name: 'Global',
                isSelected: true,
                configs: {},
                repositories: [
                    {
                        id: 'repo-1',
                        name: 'hive-inventory',
                        isSelected: true,
                        configs: {
                            kodusConfigFileOverridesWebPreferences: true,
                        },
                        directories: [],
                    },
                ],
            } as any,
            'main',
            [],
        );

        expect(merged.suggestionControl?.severityLevelFilter).toBe('high');
        expect(merged.runOnDraft).toBe(false);
    });
});
