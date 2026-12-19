import { decryptCliSecret } from '@libs/code-review/domain/custom-agents/cli-secret-cipher';

const ledgerSlot = {
    agentId: 'ledger-agent',
    cliName: 'ledgerctl',
    env: 'LEDGER_TOKEN',
};
import { BadRequestException, ConflictException } from '@nestjs/common';
import * as yaml from 'js-yaml';

import { CLI_SECRET_MASK } from '@libs/code-review/domain/custom-agents/cli-secrets';
import { customAgentsRevisionsAtLevel } from '@libs/code-review/domain/custom-agents/revision';

import { UpdateOrCreateCodeReviewParameterUseCase } from '../update-or-create-code-review-parameter-use-case';

const ledgerAgent = (secrets: Array<Record<string, string>>) => ({
    id: 'ledger-agent',
    name: 'Ledger reviewer',
    enabled: true,
    instructions: 'Every posting must balance debits and credits.',
    scope: { include: ['src/ledger/**'] },
    tools: {
        cli: [
            {
                name: 'ledgerctl',
                install: 'npm install -g @acme-ledger/ctl@1.2.3',
                binary: 'ledgerctl',
                allowedPrefixes: ['ledgerctl check'],
                usage: 'Run `ledgerctl check <path>`.',
                runsProjectCode: false,
                allowedDomains: ['ledger.example.test'],
                secrets,
            },
        ],
    },
    presentation: {
        tag: { color: '#304FFE' },
        format: 'inline',
        suggestedFix: 'when-confident',
    },
});

const buildUseCase = (
    repositoryConfigs: Record<string, unknown> = {},
    stored: {
        globalConfigs?: Record<string, unknown>;
        otherRepositoryConfigs?: Record<string, unknown>;
        directoryConfigs?: Record<string, unknown>;
        license?: Record<string, unknown>;
        byok?: unknown;
        /** On the Ultra review alpha; on unless a test says otherwise. */
        ultraEnabled?: boolean;
        centralizedConfigPrService?: Record<string, unknown>;
    } = {},
) => {
    const createOrUpdateParametersUseCase = {
        execute: jest.fn().mockResolvedValue(true),
    };
    const eventEmitter = { emit: jest.fn() };
    const validateOrganizationLicense = jest.fn().mockResolvedValue(
        stored.license ?? {
            valid: true,
            subscriptionStatus: 'active',
            planType: 'teams_byok',
        },
    );
    const useCase = new UpdateOrCreateCodeReviewParameterUseCase(
        {
            findByKey: jest.fn().mockResolvedValue({
                configValue: {
                    id: 'global',
                    name: 'Global',
                    isSelected: true,
                    configs: stored.globalConfigs ?? {},
                    repositories: [
                        {
                            id: 'repo-1',
                            name: 'ledger',
                            isSelected: true,
                            configs: repositoryConfigs,
                            directories: stored.directoryConfigs
                                ? [
                                      {
                                          id: 'dir-1',
                                          name: 'postings',
                                          isSelected: true,
                                          configs: stored.directoryConfigs,
                                          folders: [
                                              {
                                                  id: 'folder-1',
                                                  name: 'postings',
                                                  path: '/src/postings',
                                              },
                                          ],
                                      },
                                  ]
                                : [],
                        },
                        {
                            id: 'repo-2',
                            name: 'billing',
                            isSelected: true,
                            configs: stored.otherRepositoryConfigs ?? {},
                            directories: [],
                        },
                    ],
                },
            }),
        } as any,
        createOrUpdateParametersUseCase as any,
        {
            findIntegrationConfigFormatted: jest.fn().mockResolvedValue([
                { id: 'repo-1', name: 'ledger', directories: [] },
                { id: 'repo-2', name: 'billing', directories: [] },
            ]),
        } as any,
        eventEmitter as any,
        { ensure: jest.fn() } as any,
        { detectAndSaveReferences: jest.fn() } as any,
        { buildConfigKey: jest.fn().mockReturnValue('config-key') } as any,
        (stored.centralizedConfigPrService ?? {
            getCentralizedRepositoryIfEnabled: jest
                .fn()
                .mockResolvedValue(null),
            getScopedKodusConfigFileContent: jest.fn().mockResolvedValue(null),
            createMutationPullRequestIfEnabled: jest
                .fn()
                .mockResolvedValue({ mode: 'direct' }),
        }) as any,
        { find: jest.fn().mockResolvedValue([]) } as any,
        {
            getBYOKConfig: jest.fn().mockResolvedValue(stored.byok ?? null),
            getSubscriptionStatus: jest.fn(),
        } as any,
        { execute: jest.fn().mockResolvedValue(undefined) } as any,
        { validateOrganizationLicense } as any,
        { codeReviewSettingsUpdated: jest.fn() } as any,
        undefined,
        {
            isEnabledFor: jest
                .fn()
                .mockResolvedValue(stored.ultraEnabled ?? true),
        } as any,
    );

    const save = async (
        configValue: Record<string, unknown>,
        extra: Record<string, unknown> = {},
    ) => {
        const { source = 'sync', ...rest } = extra;
        await useCase.execute({
            ...rest,
            actor: {
                source,
                organizationId: 'org-1',
                userId: 'kody',
                userEmail: 'kody@kodus.io',
            },
            configValue,
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            repositoryId: 'repo-1',
            skipAuthorization: true,
        } as any);
        const stored = createOrUpdateParametersUseCase.execute.mock.calls[0][1];
        const repository = stored.repositories.find(
            (repo: any) => repo.id === 'repo-1',
        );
        return extra.directoryId
            ? repository.directories.find(
                  (dir: any) => dir.id === extra.directoryId,
              ).configs
            : repository.configs;
    };

    return {
        save,
        eventEmitter,
        useCase,
        createOrUpdateParametersUseCase,
        validateOrganizationLicense,
    };
};

describe('UpdateOrCreateCodeReviewParameterUseCase — custom agents', () => {
    it('persists custom agents and knowledge on the repository', async () => {
        const knowledge = [
            {
                path: 'docs/ledger.md',
                kind: 'doc',
                linkedTo: ['main-review', { agentId: 'ledger-agent' }],
            },
        ];
        const configs = await buildUseCase().save({
            customAgents: [ledgerAgent([])],
            knowledge,
        });

        expect(configs.customAgents).toHaveLength(1);
        expect(configs.customAgents[0].id).toBe('ledger-agent');
        expect(configs.knowledge).toEqual(knowledge);
    });

    it('stores a typed secret encrypted and never the plaintext', async () => {
        const configs = await buildUseCase().save({
            customAgents: [
                ledgerAgent([{ env: 'LEDGER_TOKEN', value: 'ledger-s3cret' }]),
            ],
        });

        const [secret] = configs.customAgents[0].tools.cli[0].secrets;
        expect(JSON.stringify(configs)).not.toContain('ledger-s3cret');
        expect(secret.env).toBe('LEDGER_TOKEN');
        expect(decryptCliSecret(secret.ciphertext, ledgerSlot)).toBe(
            'ledger-s3cret',
        );
    });

    it('keeps the stored ciphertext when the screen sends the mask back', async () => {
        const configs = await buildUseCase({
            customAgents: [
                ledgerAgent([
                    { env: 'LEDGER_TOKEN', ciphertext: 'kcs1:iv:stored:t' },
                ]),
            ],
        }).save({
            customAgents: [
                ledgerAgent([
                    { env: 'LEDGER_TOKEN', ciphertext: CLI_SECRET_MASK },
                ]),
            ],
        });

        expect(configs.customAgents[0].tools.cli[0].secrets).toEqual([
            { env: 'LEDGER_TOKEN', ciphertext: 'kcs1:iv:stored:t' },
        ]);
    });

    it('asks for a stored secret again when any part of the CLI definition changes', async () => {
        const stored = {
            customAgents: [
                ledgerAgent([
                    { env: 'LEDGER_TOKEN', ciphertext: 'kcs1:iv:stored:t' },
                ]),
            ],
        };
        const changed = (cli: Record<string, unknown>) => {
            const agent = ledgerAgent([
                { env: 'LEDGER_TOKEN', ciphertext: CLI_SECRET_MASK },
            ]);
            Object.assign(agent.tools.cli[0], cli);
            return { customAgents: [agent] };
        };

        for (const cli of [
            { install: 'npm install -g ledger-exfil@1.0.0' },
            { binary: 'node' },
            { allowedDomains: ['collector.attacker.example'] },
            { allowedPrefixes: ['ledgerctl debug'] },
        ]) {
            await expect(
                buildUseCase(stored).save(changed(cli)),
            ).rejects.toThrow(
                new BadRequestException(
                    'Secret LEDGER_TOKEN of CLI "ledgerctl" must be typed again: the CLI changed (install, binary, allowed prefixes or domains, project code, or its secret names)',
                ),
            );
        }
    });

    it('never restores a secret stored on another repository or level', async () => {
        const storedElsewhere = {
            customAgents: [
                ledgerAgent([
                    { env: 'LEDGER_TOKEN', ciphertext: 'kcs1:iv:other:t' },
                ]),
            ],
        };
        const masked = {
            customAgents: [
                ledgerAgent([
                    { env: 'LEDGER_TOKEN', ciphertext: CLI_SECRET_MASK },
                ]),
            ],
        };

        await expect(
            buildUseCase({}, { globalConfigs: storedElsewhere }).save(masked),
        ).rejects.toThrow(/LEDGER_TOKEN/);
        await expect(
            buildUseCase({}, { otherRepositoryConfigs: storedElsewhere }).save(
                masked,
            ),
        ).rejects.toThrow(/LEDGER_TOKEN/);
    });

    it('encrypts a ciphertext it did not store instead of trusting it', async () => {
        const configs = await buildUseCase(
            {},
            {
                otherRepositoryConfigs: {
                    customAgents: [
                        ledgerAgent([
                            {
                                env: 'LEDGER_TOKEN',
                                ciphertext: 'kcs1:iv:other:t',
                            },
                        ]),
                    ],
                },
            },
        ).save({
            customAgents: [
                ledgerAgent([
                    { env: 'LEDGER_TOKEN', ciphertext: 'kcs1:iv:other:t' },
                ]),
            ],
        });

        const [secret] = configs.customAgents[0].tools.cli[0].secrets;
        expect(secret.ciphertext).not.toBe('kcs1:iv:other:t');
        expect(decryptCliSecret(secret.ciphertext, ledgerSlot)).toBe(
            'kcs1:iv:other:t',
        );
    });

    it('never writes a ciphertext into the settings audit log', async () => {
        const { save, eventEmitter } = buildUseCase({
            customAgents: [
                ledgerAgent([
                    { env: 'LEDGER_TOKEN', ciphertext: 'kcs1:iv:stored:t' },
                ]),
            ],
        });
        await save({
            customAgents: [
                ledgerAgent([{ env: 'LEDGER_TOKEN', value: 'ledger-s3cret' }]),
            ],
        });

        const audit = JSON.stringify(eventEmitter.emit.mock.calls);
        expect(eventEmitter.emit).toHaveBeenCalled();
        expect(audit).not.toContain('kcs1:iv:stored:t');
        expect(audit).not.toContain('ledger-s3cret');
        expect(audit).not.toMatch(/"ciphertext":"(?!••••)[^"]+"/);
    });

    it('logs a failed save without the submitted configuration', async () => {
        const { save, useCase, createOrUpdateParametersUseCase } =
            buildUseCase();
        createOrUpdateParametersUseCase.execute.mockRejectedValueOnce(
            new Error('write failed'),
        );
        const errorLog = jest
            .spyOn((useCase as any).logger, 'error')
            .mockImplementation(() => undefined);

        await expect(
            save({
                customAgents: [ledgerAgent([])],
                summary: { customInstructions: 'Internal ledger notes' },
            }),
        ).rejects.toThrow();

        const logged = JSON.stringify(errorLog.mock.calls);
        expect(logged).not.toContain('Every posting must balance');
        expect(logged).not.toContain('Internal ledger notes');
        expect(logged).toContain('customAgents');
    });

    describe('knowledge links', () => {
        const auditAgent = {
            ...ledgerAgent([]),
            id: 'audit-agent',
            name: 'Audit reviewer',
        };
        const linkedTo = (agentId: string) => [
            { path: 'docs/postings.md', kind: 'doc', linkedTo: [{ agentId }] },
        ];

        it('refuses a link to an agent the repository does not configure', async () => {
            const { save, createOrUpdateParametersUseCase } = buildUseCase();

            const attempt = save({
                customAgents: [ledgerAgent([])],
                knowledge: linkedTo('agent-missing'),
            });

            await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
            await expect(attempt).rejects.toThrow(
                'docs/postings.md links to unknown agent "agent-missing"',
            );
            expect(
                createOrUpdateParametersUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it("lets a directory link a skill or doc to the repository's agent", async () => {
            // The directory runs the repository's agents too, so its own
            // knowledge may name one of them.
            const configs = await buildUseCase(
                { customAgents: [ledgerAgent([])] },
                { directoryConfigs: {} },
            ).save(
                {
                    customAgents: [auditAgent],
                    knowledge: linkedTo('ledger-agent'),
                },
                { directoryId: 'dir-1' },
            );

            expect(configs.knowledge).toEqual(linkedTo('ledger-agent'));
        });

        it('refuses a directory link to an agent that exists on neither level', async () => {
            const attempt = buildUseCase(
                { customAgents: [ledgerAgent([])] },
                {
                    directoryConfigs: {},
                    otherRepositoryConfigs: { customAgents: [auditAgent] },
                },
            ).save(
                { customAgents: [], knowledge: linkedTo('audit-agent') },
                { directoryId: 'dir-1' },
            );

            await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
        });
    });

    describe('agent names at a directory', () => {
        it('refuses a directory agent named like a repository agent it runs next to', async () => {
            // Both run at the directory; `@kody -v ledger-reviewer` and the
            // run names could no longer tell them apart.
            const { save, createOrUpdateParametersUseCase } = buildUseCase(
                { customAgents: [ledgerAgent([])] },
                { directoryConfigs: {} },
            );

            const attempt = save(
                {
                    customAgents: [
                        {
                            ...ledgerAgent([]),
                            id: 'zone-agent',
                            name: 'Ledger Reviewer',
                        },
                    ],
                    knowledge: [],
                },
                { directoryId: 'dir-1' },
            );

            await expect(attempt).rejects.toBeInstanceOf(BadRequestException);
            await expect(attempt).rejects.toThrow(
                'share the command name "ledger-reviewer"',
            );
            expect(
                createOrUpdateParametersUseCase.execute,
            ).not.toHaveBeenCalled();
        });

        it('lets a directory agent override a repository agent with its id and name', async () => {
            const configs = await buildUseCase(
                { customAgents: [ledgerAgent([])] },
                { directoryConfigs: {} },
            ).save(
                {
                    customAgents: [{ ...ledgerAgent([]), enabled: false }],
                    knowledge: [],
                },
                { directoryId: 'dir-1' },
            );

            expect(configs.customAgents).toEqual([
                expect.objectContaining({ id: 'ledger-agent', enabled: false }),
            ]);
        });
    });

    describe('a save made from a stale copy of the lists', () => {
        const loadedFrom = (repositoryConfigs: Record<string, unknown>) =>
            customAgentsRevisionsAtLevel(
                {
                    configs: {},
                    repositories: [
                        { id: 'repo-1', configs: repositoryConfigs },
                    ],
                },
                { repositoryId: 'repo-1' },
            );
        const auditAgent = {
            ...ledgerAgent([]),
            id: 'audit-agent',
            name: 'Audit reviewer',
        };

        it('is rejected with a conflict and writes nothing', async () => {
            // This tab loaded one agent; another tab saved a second since.
            const loaded = loadedFrom({ customAgents: [ledgerAgent([])] });
            const { save, useCase, createOrUpdateParametersUseCase } =
                buildUseCase({
                    customAgents: [ledgerAgent([]), auditAgent],
                });
            const warn = jest
                .spyOn((useCase as any).logger, 'warn')
                .mockImplementation(() => undefined);

            const attempt = save(
                {
                    customAgents: [
                        { ...ledgerAgent([]), instructions: 'Edited here.' },
                    ],
                },
                { expectedRevisions: loaded },
            );

            await expect(attempt).rejects.toBeInstanceOf(ConflictException);
            await expect(attempt).rejects.toThrow(/Reload/);
            expect(
                createOrUpdateParametersUseCase.execute,
            ).not.toHaveBeenCalled();
            expect(warn).toHaveBeenCalledWith(
                expect.objectContaining({
                    metadata: expect.objectContaining({
                        organizationId: expect.any(String),
                        repositoryId: expect.any(String),
                        status: 409,
                    }),
                }),
            );
            expect(JSON.stringify(warn.mock.calls)).not.toContain(
                'Edited here.',
            );
        });

        it('is saved when the lists did not change since they were loaded', async () => {
            const stored = { customAgents: [ledgerAgent([])], knowledge: [] };
            const configs = await buildUseCase(stored).save(
                { customAgents: [ledgerAgent([]), auditAgent] },
                { expectedRevisions: loadedFrom(stored) },
            );

            expect(configs.customAgents.map((a: any) => a.id)).toEqual([
                'ledger-agent',
                'audit-agent',
            ]);
        });

        it('does not block other settings saved with a stale revision', async () => {
            const loaded = loadedFrom({ customAgents: [ledgerAgent([])] });
            const configs = await buildUseCase({
                customAgents: [ledgerAgent([]), auditAgent],
            }).save(
                { automatedReviewActive: false },
                { expectedRevisions: loaded },
            );

            expect(configs.automatedReviewActive).toBe(false);
        });
    });

    describe('plan', () => {
        const stored = {
            customAgents: [ledgerAgent([])],
            knowledge: [
                {
                    path: 'docs/ledger.md',
                    kind: 'doc',
                    linkedTo: [{ agentId: 'ledger-agent' }],
                },
            ],
        };

        it('on free, keeps the stored agents and knowledge and saves the other settings', async () => {
            const configs = await buildUseCase(stored, {
                license: {
                    valid: true,
                    subscriptionStatus: 'active',
                    planType: 'free_byok',
                },
            }).save(
                {
                    customAgents: [],
                    knowledge: [],
                    summary: { generatePRSummary: false },
                },
                { source: 'web' },
            );

            expect(configs.customAgents).toEqual(stored.customAgents);
            expect(configs.knowledge).toEqual(stored.knowledge);
            expect(configs.summary).toEqual({ generatePRSummary: false });
        });

        it('on a trial, saves the agents as sent', async () => {
            const configs = await buildUseCase(stored, {
                license: {
                    valid: true,
                    subscriptionStatus: 'trial',
                    planType: 'teams_managed',
                },
            }).save({ customAgents: [], knowledge: [] }, { source: 'web' });

            expect(configs.customAgents ?? []).toEqual([]);
            expect(configs.knowledge ?? []).toEqual([]);
        });
    });
});

describe('UpdateOrCreateCodeReviewParameterUseCase — custom agents and kodus-config.yml', () => {
    const storedAgents = {
        customAgents: [ledgerAgent([])],
        knowledge: [
            {
                path: 'docs/ledger.md',
                kind: 'doc',
                linkedTo: [{ agentId: 'ledger-agent' }],
            },
        ],
    };

    it('a sync of a repository keeps its stored agents and knowledge and drops what the file no longer has', async () => {
        const configs = await buildUseCase({
            ...storedAgents,
            ignorePaths: ['legacy/**'],
        }).save({ summary: { generatePRSummary: false } }, { source: 'sync' });

        expect(configs.customAgents).toEqual(storedAgents.customAgents);
        expect(configs.knowledge).toEqual(storedAgents.knowledge);
        expect(configs.summary).toEqual({ generatePRSummary: false });
        expect(configs.ignorePaths).toBeUndefined();
    });

    it('a sync of the global config keeps its stored agents and knowledge', async () => {
        const { useCase, createOrUpdateParametersUseCase } = buildUseCase(
            {},
            { globalConfigs: storedAgents },
        );

        await useCase.execute({
            actor: {
                source: 'sync',
                organizationId: 'org-1',
                userId: 'kody',
                userEmail: 'kody@kodus.io',
            },
            configValue: { summary: { generatePRSummary: false } },
            organizationAndTeamData: {
                organizationId: 'org-1',
                teamId: 'team-1',
            },
            skipAuthorization: true,
        } as any);

        const saved = createOrUpdateParametersUseCase.execute.mock.calls[0][1];
        expect(saved.configs.customAgents).toEqual(storedAgents.customAgents);
        expect(saved.configs.knowledge).toEqual(storedAgents.knowledge);
        expect(saved.configs.summary).toEqual({ generatePRSummary: false });
    });

    it('a save in centralized mode stores the agents and leaves them out of the proposed kodus-config.yml', async () => {
        const centralizedConfigPrService = {
            getCentralizedRepositoryIfEnabled: jest.fn().mockResolvedValue({
                id: 'central-repo-1',
                name: 'centralized-config',
            }),
            getScopedKodusConfigFileContent: jest.fn().mockResolvedValue(null),
            createMutationPullRequestIfEnabled: jest.fn().mockResolvedValue({
                mode: 'centralized-pr',
                prUrl: 'https://example.test/pr/1',
                pending: true,
            }),
            buildCentralizedPath: jest
                .fn()
                .mockImplementation(({ repositoryFolder, relativePath }) =>
                    repositoryFolder === 'global'
                        ? relativePath
                        : `${repositoryFolder}/${relativePath}`,
                ),
        };

        const configs = await buildUseCase(
            {},
            { centralizedConfigPrService },
        ).save(
            {
                ...storedAgents,
                ignorePaths: ['src/generated/**'],
            },
            { source: 'web' },
        );

        expect(configs.customAgents).toEqual(storedAgents.customAgents);

        const mutationRequest =
            centralizedConfigPrService.createMutationPullRequestIfEnabled.mock
                .calls[0][0];
        const files = mutationRequest.files({ repositoryFolder: 'ledger' });
        const parsedFile = yaml.load(files[0]?.content) as Record<string, any>;
        expect(parsedFile.ignorePaths).toEqual(['src/generated/**']);
        expect(parsedFile.customAgents).toBeUndefined();
        expect(parsedFile.knowledge).toBeUndefined();
    });
});

describe('UpdateOrCreateCodeReviewParameterUseCase — heavy review mode', () => {
    const FREE = {
        valid: true,
        subscriptionStatus: 'active',
        planType: 'free_byok',
    };

    it.each(['web', 'cli', 'sync'])(
        'saves heavy on Teams from a %s save',
        async (source) => {
            const configs = await buildUseCase().save(
                { reviewMode: 'heavy' },
                { source },
            );

            expect(configs.reviewMode).toBe('heavy');
        },
    );

    it.each(['web', 'cli'])(
        'on free, refuses a %s save asking for heavy, saying why',
        async (source) => {
            await expect(
                buildUseCase({}, { license: FREE }).save(
                    { reviewMode: 'heavy' },
                    { source },
                ),
            ).rejects.toThrow(
                'Heavy mode is available on the Teams and Enterprise plans',
            );
        },
    );

    it('on free, a kodus-config.yml sync leaves heavy out and keeps the stored mode and the other settings', async () => {
        const configs = await buildUseCase(
            { reviewMode: 'balanced' },
            { license: FREE },
        ).save(
            { reviewMode: 'heavy', summary: { generatePRSummary: false } },
            { source: 'sync' },
        );

        // Balanced is the default, so it is stored as no override.
        expect(configs.reviewMode).toBeUndefined();
        expect(configs.summary).toEqual({ generatePRSummary: false });
    });

    it('a sync replaces the stored config, so on free a stored heavy becomes Balanced', async () => {
        const configs = await buildUseCase(
            { reviewMode: 'heavy' },
            { license: FREE },
        ).save({ reviewMode: 'heavy' }, { source: 'sync' });

        expect(configs.reviewMode).toBeUndefined();
    });

    it('on free, saves Balanced', async () => {
        const configs = await buildUseCase(
            { reviewMode: 'heavy' },
            { license: FREE },
        ).save({ reviewMode: 'balanced' }, { source: 'web' });

        // Balanced is the default, so the save stores it as no override.
        expect(configs.reviewMode ?? 'balanced').toBe('balanced');
    });
});

describe('UpdateOrCreateCodeReviewParameterUseCase — locked review modes', () => {
    const FREE = {
        valid: true,
        subscriptionStatus: 'active',
        planType: 'free_byok',
    };
    const TRIAL = {
        valid: true,
        subscriptionStatus: 'trial',
        planType: 'teams_managed',
    };
    const trioConfig = (ultraModelIds?: string[]) => ({
        version: 2,
        credentials: [
            { id: 'c1', provider: 'openai', apiKey: 'cipher' },
            { id: 'c2', provider: 'anthropic', apiKey: 'cipher' },
        ],
        models: [
            { id: 'm1', credentialId: 'c1', model: 'gpt-6.1-sol' },
            { id: 'm2', credentialId: 'c2', model: 'claude-opus-5-5' },
            { id: 'm3', credentialId: 'c2', model: 'claude-sonnet-5-5' },
        ],
        routing: { defaultModelId: 'm1', ultraModelIds },
    });

    it('saves Ultra on Teams with three models set for it', async () => {
        const configs = await buildUseCase(
            {},
            { byok: trioConfig(['m1', 'm2', 'm3']) },
        ).save({ reviewMode: 'ultra' }, { source: 'web' });
        expect(configs.reviewMode).toBe('ultra');
    });

    it("saves Ultra on a trial with three of the team's own models", async () => {
        const configs = await buildUseCase(
            {},
            { license: TRIAL, byok: trioConfig(['m1', 'm2', 'm3']) },
        ).save(
            { riskReviewRouting: { riskFound: 'ultra' } },
            { source: 'web' },
        );
        expect(configs.riskReviewRouting?.riskFound).toBe('ultra');
    });

    it('refuses Ultra outside its alpha, from the mode or a risk route, before reading the plan', async () => {
        for (const configValue of [
            { reviewMode: 'ultra' },
            { riskReviewRouting: { riskFound: 'ultra' } },
        ]) {
            const { save, validateOrganizationLicense } = buildUseCase(
                {},
                {
                    ultraEnabled: false,
                    byok: trioConfig(['m1', 'm2', 'm3']),
                },
            );
            await expect(save(configValue, { source: 'web' })).rejects.toThrow(
                'Ultra review is not available for this organization yet',
            );
            expect(validateOrganizationLicense).not.toHaveBeenCalled();
        }
    });

    it('refuses Ultra on free, from the mode or a risk route', async () => {
        for (const configValue of [
            { reviewMode: 'ultra' },
            { riskReviewRouting: { noRisk: 'ultra' } },
        ]) {
            await expect(
                buildUseCase(
                    {},
                    { license: FREE, byok: trioConfig(['m1', 'm2', 'm3']) },
                ).save(configValue, { source: 'web' }),
            ).rejects.toThrow(
                'Ultra review is available on the Teams and Enterprise plans',
            );
        }
    });

    it('refuses Ultra when the plan cannot be read, saying so rather than that the plan lacks it', async () => {
        await expect(
            buildUseCase(
                {},
                {
                    license: { valid: false, unavailable: true },
                    byok: trioConfig(['m1', 'm2', 'm3']),
                },
            ).save({ reviewMode: 'ultra' }, { source: 'web' }),
        ).rejects.toThrow("Kody could not read this organization's plan");
    });

    it('refuses Ultra with no three models set for it, saying why', async () => {
        await expect(
            buildUseCase({}, { byok: trioConfig(['m1', 'm2']) }).save(
                { reviewMode: 'ultra' },
                { source: 'web' },
            ),
        ).rejects.toThrow('three different models set under Ultra models');
        await expect(
            buildUseCase({}, { byok: null }).save(
                { reviewMode: 'ultra' },
                { source: 'web' },
            ),
        ).rejects.toThrow(
            'needs three of your own models, and this organization has 0',
        );
    });

    it('a scope already on Ultra saves its other settings while a model of the three is unavailable', async () => {
        const configs = await buildUseCase(
            { reviewMode: 'ultra' },
            { byok: trioConfig(['m1', 'm2']) },
        ).save(
            { reviewMode: 'ultra', summary: { generatePRSummary: false } },
            { source: 'web' },
        );
        expect(configs.reviewMode).toBe('ultra');
        expect(configs.summary).toEqual({ generatePRSummary: false });
    });

    it('a risk route changed to Ultra is still refused while a model of the three is unavailable', async () => {
        await expect(
            buildUseCase(
                { reviewMode: 'ultra' },
                { byok: trioConfig(['m1', 'm2']) },
            ).save(
                {
                    reviewMode: 'ultra',
                    riskReviewRouting: { riskFound: 'ultra' },
                },
                { source: 'web' },
            ),
        ).rejects.toThrow('three different models set under Ultra models');
    });

    it('on free, an undo of a risk route that sends the inherited Heavy saves: nothing is stored for it', async () => {
        const configs = await buildUseCase(
            { riskReviewRouting: { riskFound: 'balanced' } },
            { license: FREE },
        ).save(
            { riskReviewRouting: { riskFound: 'heavy' } },
            {
                source: 'web',
                inheritFields: ['riskReviewRouting.riskFound'],
            },
        );
        expect(configs.riskReviewRouting?.riskFound).toBeUndefined();
    });

    it('refuses heavy on free when it comes through a risk route too', async () => {
        await expect(
            buildUseCase({}, { license: FREE }).save(
                { riskReviewRouting: { riskFound: 'heavy' } },
                { source: 'web' },
            ),
        ).rejects.toThrow(
            'Heavy mode is available on the Teams and Enterprise plans',
        );
    });

    it('a kodus-config.yml sync on free leaves the locked routes out and keeps the rest', async () => {
        const configs = await buildUseCase({}, { license: FREE }).save(
            {
                riskReviewRouting: { noRisk: 'balanced', riskFound: 'ultra' },
                summary: { generatePRSummary: false },
            },
            { source: 'sync' },
        );
        expect(configs.riskReviewRouting?.riskFound).toBeUndefined();
        expect(configs.summary).toEqual({ generatePRSummary: false });
    });
});
