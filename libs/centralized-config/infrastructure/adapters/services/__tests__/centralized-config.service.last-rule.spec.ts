/**
 * A Git connection's own centralized config holds no root kodus-config.yml,
 * so "no config file found" cannot prove the repository was read. The tree
 * read itself does: one read feeds both discoveries, and its file count tells
 * "the last rule file was removed" apart from "the read came back empty".
 */
import { createLogger } from '@libs/core/log/logger';
import { ParametersKey } from '@libs/core/domain/enums';
import {
    KodyRuleCentralizedStatus,
    KodyRulesStatus,
    KodyRulesType,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

import { CentralizedConfigService } from '../centralized-config.service';

const connectionB = {
    organizationId: 'org-1',
    teamId: 'team-1',
    integrationId: 'gl-b',
};
const actor = {
    organizationId: 'org-1',
    source: 'sync' as const,
    userEmail: 'kody@kodus.io',
    userId: 'kody',
};
const source = {
    repositoryId: 'cfg-b',
    connectionId: 'gl-b',
    connectionScoped: true,
};
const rulePath = 'repo-1/.kody-rules/review/last.yml';

const lastRule = {
    uuid: 'uuid-last',
    title: 'last',
    rule: 'rule text',
    severity: 'high',
    status: KodyRulesStatus.ACTIVE,
    repositoryId: 'repo-1',
    type: KodyRulesType.STANDARD,
    centralizedConfig: {
        path: rulePath,
        status: KodyRuleCentralizedStatus.SYNCED,
        sourceRepositoryId: 'cfg-b',
        sourceConnectionId: 'gl-b',
        connectionScoped: true,
    },
};

function build(tree: Array<{ path: string; type: string }> = []) {
    const deleteRule = { execute: jest.fn().mockResolvedValue(true) };
    const codeManagementService = {
        connectionServerKey: jest.fn(),
        getRepositoryTree: jest.fn().mockResolvedValue(tree),
    };
    const service = new CentralizedConfigService(
        {
            findByKey: jest.fn(async (key: string) =>
                key === ParametersKey.CENTRALIZED_CONFIG
                    ? {
                          configValue: {
                              enabled: true,
                              repository: { id: 'cfg-b', name: 'cfg-b' },
                              connectionScoped: true,
                          },
                      }
                    : undefined,
            ),
            findActiveByKeyInOrganization: jest.fn().mockResolvedValue([]),
        } as any,
        {
            findIntegrationConfigFormatted: jest
                .fn()
                .mockResolvedValue([{ id: 'repo-1', name: 'repo-1' }]),
        } as any,
        codeManagementService as any,
        { execute: jest.fn() } as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        {} as any,
        { execute: jest.fn().mockResolvedValue({}) } as any,
        deleteRule as any,
        {
            findByOrganizationId: jest.fn().mockResolvedValue({
                rules: [lastRule],
                toJson: () => ({ rules: [lastRule] }),
            }),
        } as any,
        { lastDetectionFailed: jest.fn().mockResolvedValue(false) } as any,
    );
    return { service, deleteRule, codeManagementService };
}

describe("a Git connection's own centralized config", () => {
    beforeAll(() => {
        for (const level of ['log', 'warn', 'error'] as const) {
            jest.spyOn(createLogger(''), level).mockImplementation(() => {});
        }
    });

    it('deletes its last rule once the file is gone and the read found the rest of the repository', async () => {
        const { service, deleteRule } = build();

        await service.removeStaleKodyRules({
            organizationAndTeamData: connectionB,
            ruleFiles: [],
            configFiles: [],
            repositoryFileCount: 1,
            actor,
            source,
        });

        expect(deleteRule.execute).toHaveBeenCalledWith('uuid-last', actor);
    });

    it('keeps its rules when the read came back empty', async () => {
        const { service, deleteRule } = build();

        await service.removeStaleKodyRules({
            organizationAndTeamData: connectionB,
            ruleFiles: [],
            configFiles: [],
            repositoryFileCount: 0,
            actor,
            source,
        });

        expect(deleteRule.execute).not.toHaveBeenCalled();
    });

    it('discovers its config and rule files from one read of the repository', async () => {
        const { service, codeManagementService } = build([
            { path: 'default-kodus-config.yml', type: 'file' },
            { path: 'repo-1', type: 'directory' },
            { path: rulePath, type: 'file' },
        ]);
        const repository = { id: 'cfg-b', name: 'cfg-b' };

        const tree = await service.readRepositoryTree(connectionB, repository);
        const configFiles = await service.discoverConfigFiles({
            organizationAndTeamData: connectionB,
            repository,
            tree,
        });
        const ruleFiles = await service.discoverKodyRulesFiles({
            organizationAndTeamData: connectionB,
            repository,
            tree,
        });

        expect(codeManagementService.getRepositoryTree).toHaveBeenCalledTimes(
            1,
        );
        expect(tree.files).toHaveLength(2);
        expect(configFiles).toEqual([]);
        expect(ruleFiles.map((file) => file.path)).toEqual([rulePath]);
    });
});
