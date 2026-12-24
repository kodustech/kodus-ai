import { NotFoundException } from '@nestjs/common';

import { TEAM_CLI_KEY_CAPABILITIES } from '@libs/organization/domain/team-cli-key/interfaces/team-cli-key.interface';

import { CliKodyRulesController } from '../cli/cli-kody-rules.controller';

const KEY = 'kodus_test';

const STORED = [
    { uuid: 'rule-own', repositoryId: 'repo-own', title: 'own' },
    { uuid: 'rule-global', repositoryId: 'global', title: 'global' },
    { uuid: 'rule-other', repositoryId: 'repo-other', title: 'other team' },
];

function build() {
    const createOrUpdate = { execute: jest.fn(async (rule: unknown) => rule) };
    const find = {
        execute: jest.fn(async (_org: string, filter: { uuid?: string }) =>
            filter?.uuid
                ? STORED.filter((rule) => rule.uuid === filter.uuid)
                : STORED,
        ),
    };
    const integrationConfigService = {
        findIntegrationConfigFormatted: jest.fn(async () => [
            { id: 'repo-own', name: 'own' },
            { id: 7, name: 'numeric' },
        ]),
    };
    const controller = new CliKodyRulesController(
        {
            validateKey: jest.fn(async () => ({
                organization: { uuid: 'org-1' },
                team: { uuid: 'team-1' },
                config: {
                    capabilities: [TEAM_CLI_KEY_CAPABILITIES.KODY_RULES_MANAGE],
                },
            })),
        } as any,
        integrationConfigService as any,
        createOrUpdate as any,
        find as any,
    );
    return { controller, createOrUpdate, find, integrationConfigService };
}

describe('CliKodyRulesController — a team key reaches the rules of its team', () => {
    it("reads the repositories of the key's own team", async () => {
        const { controller, integrationConfigService } = build();

        await controller.listKodyRules(KEY);

        expect(
            integrationConfigService.findIntegrationConfigFormatted,
        ).toHaveBeenCalledWith(expect.anything(), {
            organizationId: 'org-1',
            teamId: 'team-1',
        });
    });

    describe('list', () => {
        it("leaves out the rules of another team's repository", async () => {
            const { controller } = build();

            const rules = await controller.listKodyRules(KEY);

            expect(rules.map((rule: { uuid: string }) => rule.uuid)).toEqual([
                'rule-own',
                'rule-global',
            ]);
        });

        it("does not answer for another team's rule by its id", async () => {
            const { controller } = build();

            await expect(
                controller.listKodyRules(KEY, undefined, 'rule-other'),
            ).resolves.toEqual([]);
        });

        it("refuses another team's repository as a filter", async () => {
            const { controller, find } = build();

            await expect(
                controller.listKodyRules(
                    KEY,
                    undefined,
                    undefined,
                    'repo-other',
                ),
            ).rejects.toBeInstanceOf(NotFoundException);
            expect(find.execute).not.toHaveBeenCalled();
        });
    });

    describe('create', () => {
        it.each(['repo-own', '7', 'global'])(
            'writes a rule on %s',
            async (repositoryId) => {
                const { controller, createOrUpdate } = build();

                await controller.createKodyRule(
                    { title: 't', rule: 'r', repositoryId },
                    KEY,
                );

                expect(createOrUpdate.execute).toHaveBeenCalledWith(
                    expect.objectContaining({ repositoryId }),
                    'org-1',
                    undefined,
                    undefined,
                    'team-1',
                );
            },
        );

        it("refuses a rule on another team's repository", async () => {
            const { controller, createOrUpdate } = build();

            await expect(
                controller.createKodyRule(
                    { title: 't', rule: 'r', repositoryId: 'repo-other' },
                    KEY,
                ),
            ).rejects.toBeInstanceOf(NotFoundException);
            expect(createOrUpdate.execute).not.toHaveBeenCalled();
        });

        it('records the rule as written through the CLI, whatever the request says', async () => {
            const { controller, createOrUpdate } = build();

            await controller.createKodyRule(
                {
                    title: 't',
                    rule: 'r',
                    repositoryId: 'repo-own',
                    origin: 'library',
                } as any,
                KEY,
            );

            expect(createOrUpdate.execute.mock.calls[0][0]).toMatchObject({
                origin: 'cli',
            });
        });
    });

    describe('update', () => {
        it('updates a rule of its team', async () => {
            const { controller, createOrUpdate } = build();

            await controller.updateKodyRule({ title: 'new' }, 'rule-own', KEY);

            expect(createOrUpdate.execute).toHaveBeenCalledWith(
                { uuid: 'rule-own', title: 'new' },
                'org-1',
                undefined,
                undefined,
                'team-1',
            );
        });

        it.each([
            [
                "a rule of another team's repository",
                'rule-other',
                { title: 'x' },
            ],
            ['a rule that does not exist', 'rule-missing', { title: 'x' }],
        ])('does not find %s', async (_label, ruleId, body) => {
            const { controller, createOrUpdate } = build();

            await expect(
                controller.updateKodyRule(body, ruleId, KEY),
            ).rejects.toBeInstanceOf(NotFoundException);
            expect(createOrUpdate.execute).not.toHaveBeenCalled();
        });

        it("refuses to move a rule to another team's repository", async () => {
            const { controller, createOrUpdate } = build();

            await expect(
                controller.updateKodyRule(
                    { repositoryId: 'repo-other' },
                    'rule-own',
                    KEY,
                ),
            ).rejects.toBeInstanceOf(NotFoundException);
            expect(createOrUpdate.execute).not.toHaveBeenCalled();
        });

        it('sends on only what a rule author writes', async () => {
            const { controller, createOrUpdate } = build();

            await controller.updateKodyRule(
                {
                    title: 'new',
                    rule: 'text',
                    severity: 'high',
                    status: 'paused',
                    origin: 'library',
                    sourcePath: '.kody/x.md',
                    sourceRepositoryId: 'repo-other',
                    inheritance: { exclude: ['repo-other'] },
                    directoryId: 'dir',
                    organizationId: 'another-org',
                } as any,
                'rule-own',
                KEY,
            );

            expect(createOrUpdate.execute.mock.calls[0][0]).toEqual({
                uuid: 'rule-own',
                title: 'new',
                rule: 'text',
                severity: 'high',
                status: 'paused',
            });
        });
    });
});
