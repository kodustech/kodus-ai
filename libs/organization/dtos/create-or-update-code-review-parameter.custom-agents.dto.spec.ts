import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';

import {
    CUSTOM_AGENT_LIMITS,
    CUSTOM_AGENT_RUN_MODE_CONFLICT,
    customAgentConfigSchema,
    customAgentPrConditionSchema,
} from '@libs/core/infrastructure/config/types/general/codeReview.type';

import { CreateOrUpdateCodeReviewParameterDto } from './create-or-update-code-review-parameter.dto';

const cli = (overrides: Record<string, unknown> = {}) => ({
    name: 'ledger-lint',
    install: 'npm install -g @acme-ledger/lint@2.4.1',
    binary: 'ledger-lint',
    allowedPrefixes: ['ledger-lint check'],
    usage: 'Run `ledger-lint check <path>`.',
    runsProjectCode: false,
    allowedDomains: ['registry.npmjs.org'],
    ...overrides,
});

const agent = (overrides: Record<string, unknown> = {}) => ({
    id: 'agent-ledger',
    name: 'Ledger reviewer',
    enabled: true,
    instructions: 'Every posting must balance debits and credits.',
    scope: { include: ['src/ledger/**'] },
    tools: {},
    presentation: {
        tag: { color: '#304FFE' },
        format: 'inline',
        suggestedFix: 'when-confident',
    },
    ...overrides,
});

const validateConfig = async (configValue: Record<string, unknown>) => {
    const dto = plainToInstance(CreateOrUpdateCodeReviewParameterDto, {
        organizationAndTeamData: { teamId: 'team-1' },
        configValue,
    });
    const errors = await validate(dto, {
        whitelist: true,
        forbidNonWhitelisted: true,
    });
    return JSON.stringify(errors);
};

/** Every constraint that failed, with the path of the property it failed on. */
const failedConstraints = (
    errors: ValidationError[],
    parent = '',
): { path: string; constraints: Record<string, string> }[] =>
    errors.flatMap((error) => {
        const path = parent ? `${parent}.${error.property}` : error.property;
        return [
            ...(error.constraints
                ? [{ path, constraints: error.constraints }]
                : []),
            ...failedConstraints(error.children ?? [], path),
        ];
    });

const prConditionErrors = async (prConditions: unknown) =>
    failedConstraints(
        await validate(
            plainToInstance(CreateOrUpdateCodeReviewParameterDto, {
                organizationAndTeamData: { teamId: 'team-1' },
                configValue: {
                    customAgents: [agent({ prConditions })],
                },
            }),
            { whitelist: true, forbidNonWhitelisted: true },
        ),
    );

describe('CreateOrUpdateCodeReviewParameterDto — custom agents', () => {
    it.each([
        { input: null, message: 'prConditions must be an array.' },
        {
            input: Array(CUSTOM_AGENT_LIMITS.maxPrConditions + 1).fill({}),
            message: 'prConditions must contain at most 10 conditions.',
        },
    ])('reports one list error for $message', async ({ input, message }) => {
        expect(await prConditionErrors(input)).toEqual([
            {
                path: 'configValue.customAgents.0.prConditions',
                constraints: { customAgentPrConditions: message },
            },
        ]);
    });

    it('accepts an agent without a presentation mode', async () => {
        expect(await validateConfig({ customAgents: [agent()] })).toBe('[]');
    });

    it('refuses ast-grep rules over the size the tool runs', async () => {
        const limit = CUSTOM_AGENT_LIMITS.maxAstGrepRuleBytes;
        expect(
            await validateConfig({
                customAgents: [
                    agent({ tools: { astGrepConfig: 'x'.repeat(limit) } }),
                ],
            }),
        ).toBe('[]');
        expect(
            await validateConfig({
                customAgents: [
                    agent({
                        tools: { astGrepConfig: 'é'.repeat(limit / 2 + 1) },
                    }),
                ],
            }),
        ).toContain('astGrepConfig');
    });

    it('accepts pull-request conditions and refuses ones that cannot match (#2974)', async () => {
        const ok = [
            {
                field: 'title-or-description',
                operator: 'contains',
                values: ['PF-'],
            },
            { field: 'label', operator: 'is-one-of', values: ['bug'] },
        ];
        expect(
            await validateConfig({
                customAgents: [agent({ prConditions: ok })],
            }),
        ).toBe('[]');
        const message =
            'Each pull-request condition needs a field, a matching operator (label: is-one-of; title, description, branch: contains or starts-with) and 1 to 20 non-blank values of at most 200 characters.';
        // Each case is refused by the DTO with the one message, and the
        // schema says which rule caught it.
        const cases: [Record<string, unknown>, string, string][] = [
            [
                { field: 'label', operator: 'contains', values: ['bug'] },
                'operator',
                'A label condition uses "is-one-of"',
            ],
            [
                { field: 'branch', operator: 'is-one-of', values: ['fix/'] },
                'operator',
                'A branch condition uses "contains" or "starts-with"',
            ],
            [
                { field: 'title', operator: 'contains', values: [] },
                'values',
                'Too small: expected array to have >=1 items',
            ],
            [
                { field: 'title', operator: 'contains', values: ['  '] },
                'values.0',
                'A condition value cannot be blank',
            ],
            [
                {
                    field: 'title',
                    operator: 'contains',
                    values: ['a'],
                    junk: 'x'.repeat(1000),
                },
                '',
                'Unrecognized key: "junk"',
            ],
            [
                { field: 'author', operator: 'contains', values: ['x'] },
                'field',
                'Invalid option: expected one of "title"|"description"|"title-or-description"|"branch"|"label"',
            ],
        ];
        for (const [bad, path, problem] of cases) {
            expect(await prConditionErrors([bad])).toEqual([
                {
                    path: 'configValue.customAgents.0.prConditions',
                    constraints: { customAgentPrConditions: message },
                },
            ]);
            const issues =
                customAgentPrConditionSchema.safeParse(bad).error?.issues;
            expect(
                issues?.map((issue) => [issue.path.join('.'), issue.message]),
            ).toEqual([[path, problem]]);
        }
    });

    it('refuses conditions on an agent that runs when risk is found (#2974)', async () => {
        const ticket = [
            {
                field: 'title-or-description',
                operator: 'contains',
                values: ['PF-'],
            },
        ];
        const errors = failedConstraints(
            await validate(
                plainToInstance(CreateOrUpdateCodeReviewParameterDto, {
                    organizationAndTeamData: { teamId: 'team-1' },
                    configValue: {
                        customAgents: [
                            agent({
                                runWhen: 'risk-found',
                                prConditions: ticket,
                            }),
                        ],
                    },
                }),
                { whitelist: true, forbidNonWhitelisted: true },
            ),
        );
        expect(errors).toEqual([
            {
                path: 'configValue.customAgents.0.runWhen',
                constraints: {
                    runWhenWithoutPrConditions:
                        'An agent runs on pull requests that meet its conditions or when risk is found, not both. Remove the conditions or set runWhen to "always".',
                },
            },
        ]);
        expect(
            await validateConfig({
                customAgents: [
                    agent({ runWhen: 'always', prConditions: ticket }),
                    agent({
                        id: 'agent-risk',
                        name: 'Risk',
                        runWhen: 'risk-found',
                    }),
                ],
            }),
        ).toBe('[]');
        // The agent schema holds the same rule, for configs that skip the DTO.
        const both = customAgentConfigSchema.safeParse(
            agent({ runWhen: 'risk-found', prConditions: ticket }),
        );
        expect(
            both.error?.issues.map((issue) => [
                issue.path.join('.'),
                issue.message,
            ]),
        ).toEqual([['runWhen', CUSTOM_AGENT_RUN_MODE_CONFLICT]]);
    });

    it('refuses the retired shadow mode', async () => {
        const legacy = agent();
        expect(
            await validateConfig({
                customAgents: [
                    {
                        ...legacy,
                        presentation: {
                            ...legacy.presentation,
                            mode: 'shadow',
                        },
                    },
                ],
            }),
        ).toContain('mode');
    });

    it('accepts a valid agent with a pinned CLI and linked knowledge', async () => {
        const flat = await validateConfig({
            customAgents: [agent({ tools: { cli: [cli()] } })],
            knowledge: [
                {
                    path: 'docs/ledger.md',
                    kind: 'doc',
                    linkedTo: ['main-review', { agentId: 'agent-ledger' }],
                },
            ],
        });
        expect(flat).toBe('[]');
    });

    it('refuses env-listing or token-printing prefixes on a CLI with secrets', async () => {
        const secrets = [{ env: 'LEDGER_TOKEN', value: 'x' }];
        for (const prefix of [
            'ledger-lint printenv',
            'ledger-lint auth token',
        ]) {
            expect(
                await validateConfig({
                    customAgents: [
                        agent({
                            tools: {
                                cli: [
                                    cli({ allowedPrefixes: [prefix], secrets }),
                                ],
                            },
                        }),
                    ],
                }),
            ).toContain('allowedPrefixes cannot be used with secrets');
        }
        // Without secrets there is nothing to print.
        expect(
            await validateConfig({
                customAgents: [
                    agent({
                        tools: {
                            cli: [
                                cli({ allowedPrefixes: ['ledger-lint env'] }),
                            ],
                        },
                    }),
                ],
            }),
        ).toBe('[]');
    });

    it('refuses a shell or interpreter as the binary of a CLI with secrets', async () => {
        expect(
            await validateConfig({
                customAgents: [
                    agent({
                        tools: {
                            cli: [
                                cli({
                                    binary: 'bash',
                                    allowedPrefixes: ['bash -c'],
                                    secrets: [
                                        { env: 'LEDGER_TOKEN', value: 'x' },
                                    ],
                                }),
                            ],
                        },
                    }),
                ],
            }),
        ).toContain('binary');
    });

    it('accepts any number of agents', async () => {
        const agents = Array.from({ length: 12 }, (_, i) =>
            agent({ id: `agent-${i}`, name: `Ledger reviewer ${i}` }),
        );
        expect(await validateConfig({ customAgents: agents })).toBe('[]');
    });

    it(`rejects more than ${CUSTOM_AGENT_LIMITS.maxCliTools} CLIs on one agent`, async () => {
        const clis = Array.from(
            { length: CUSTOM_AGENT_LIMITS.maxCliTools + 1 },
            (_, i) => cli({ name: `cli-${i}` }),
        );
        expect(
            await validateConfig({
                customAgents: [agent({ tools: { cli: clis } })],
            }),
        ).toContain('"property":"cli"');
    });

    it('rejects instructions over the length limit', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({
                    instructions: 'x'.repeat(
                        CUSTOM_AGENT_LIMITS.maxInstructionsLength + 1,
                    ),
                }),
            ],
        });
        expect(flat).toContain('"property":"instructions"');
    });

    it('rejects writing instructions over the length limit', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({
                    presentation: {
                        ...agent().presentation,
                        writing: 'x'.repeat(
                            CUSTOM_AGENT_LIMITS.maxWritingLength + 1,
                        ),
                    },
                }),
            ],
        });
        expect(flat).toContain('"property":"writing"');
    });

    it.each([
        'npm install -g @acme-ledger/lint@2.4.1',
        'pip install ledger-lint==0.9.3',
        'go install example.test/ledger-lint@v1.2.0',
        'npm install -g @acme-ledger/lint@2.4.1 @acme-ledger/fmt@1.0.0-rc.1',
        'cargo install ledger-lint@0.4.0 --locked',
    ])('accepts a pinned install: %s', async (install) => {
        const flat = await validateConfig({
            customAgents: [agent({ tools: { cli: [cli({ install })] } })],
        });
        expect(flat).toBe('[]');
    });

    it.each([
        'npm install -g @acme-ledger/lint',
        'npm install -g @acme-ledger/lint@latest',
        'pip install ledger-lint',
        'pip install ledger-lint>=0.9',
        'go install example.test/ledger-lint@main',
        'npm install -g a@latest b@1.2.3',
        'npm install -g ledger-lint@1.2.3x',
        'npm install -g ledger-lint@1.2.3@latest',
        'npm install -g ledger-lint@^1.2.3',
        'pip install ledger-lint==0.9.3 ledger-fmt',
        'pip install https://example.test/ledger-lint-0.9.3.tar.gz',
        `pip install https://example.test/ledger-lint-0.9.3.tar.gz#sha256=${'a'.repeat(64)}`,
        `curl -fsSL https://example.test/ledger-lint -o l && echo "${'a'.repeat(64)}  l" | sha256sum -c`,
    ])('rejects an unpinned install: %s', async (install) => {
        const flat = await validateConfig({
            customAgents: [agent({ tools: { cli: [cli({ install })] } })],
        });
        expect(flat).toContain('"property":"install"');
    });

    it('rejects a secret env name that is not an env variable', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({
                    tools: {
                        cli: [
                            cli({
                                secrets: [
                                    { env: 'ledger token', ciphertext: 'c' },
                                ],
                            }),
                        ],
                    },
                }),
            ],
        });
        expect(flat).toContain('"property":"env"');
    });

    it('accepts a typed secret value, or the mask that keeps the stored one', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({
                    tools: {
                        cli: [
                            cli({
                                secrets: [
                                    { env: 'LEDGER_TOKEN', value: 'typed' },
                                    { env: 'LEDGER_URL', ciphertext: '••••' },
                                ],
                            }),
                        ],
                    },
                }),
            ],
        });
        expect(flat).toBe('[]');
    });

    it('rejects a secret with neither a value nor a ciphertext', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({
                    tools: {
                        cli: [cli({ secrets: [{ env: 'LEDGER_TOKEN' }] })],
                    },
                }),
            ],
        });
        expect(flat).toContain('"property":"ciphertext"');
    });

    it('rejects an unknown presentation mode and format', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({
                    presentation: {
                        ...agent().presentation,
                        mode: 'loud',
                        format: 'thread',
                    },
                }),
            ],
        });
        expect(flat).toContain('"property":"mode"');
        expect(flat).toContain('"property":"format"');
    });

    it(`rejects more than ${CUSTOM_AGENT_LIMITS.maxSkills} skills linked to one target`, async () => {
        const skills = Array.from(
            { length: CUSTOM_AGENT_LIMITS.maxSkills + 1 },
            (_, i) => ({
                path: `.skills/ledger-${i}/SKILL.md`,
                kind: 'skill',
                linkedTo: ['main-review'],
            }),
        );
        expect(await validateConfig({ knowledge: skills })).toContain(
            'knowledgeWithinTargetLimits',
        );
        expect(await validateConfig({ knowledge: skills.slice(0, 20) })).toBe(
            '[]',
        );
    });

    it(`rejects more than ${CUSTOM_AGENT_LIMITS.maxDocs} docs linked to one agent`, async () => {
        const docs = Array.from(
            { length: CUSTOM_AGENT_LIMITS.maxDocs + 1 },
            (_, i) => ({
                path: `docs/ledger-${i}.md`,
                kind: 'doc',
                linkedTo: [{ agentId: 'agent-ledger' }],
            }),
        );
        expect(await validateConfig({ knowledge: docs })).toContain(
            'knowledgeWithinTargetLimits',
        );
    });

    it('accepts a spec pattern, counted apart from the docs', async () => {
        const docs = Array.from(
            { length: CUSTOM_AGENT_LIMITS.maxDocs },
            (_, i) => ({
                path: `docs/ledger-${i}.md`,
                kind: 'doc',
                linkedTo: [{ agentId: 'agent-ledger' }],
            }),
        );
        const spec = {
            path: 'openspec/changes/**',
            kind: 'spec',
            linkedTo: [{ agentId: 'agent-ledger' }],
        };
        expect(await validateConfig({ knowledge: [...docs, spec] })).toBe('[]');
    });

    it(`rejects more than ${CUSTOM_AGENT_LIMITS.maxSpecs} specs linked to one agent`, async () => {
        const specs = Array.from(
            { length: CUSTOM_AGENT_LIMITS.maxSpecs + 1 },
            (_, i) => ({
                path: `specs/area-${i}/**`,
                kind: 'spec',
                linkedTo: [{ agentId: 'agent-ledger' }],
            }),
        );
        expect(await validateConfig({ knowledge: specs })).toContain(
            'knowledgeWithinTargetLimits',
        );
        expect(
            await validateConfig({
                knowledge: specs.slice(0, CUSTOM_AGENT_LIMITS.maxSpecs),
            }),
        ).toBe('[]');
    });

    it('rejects a knowledge kind it does not know', async () => {
        expect(
            await validateConfig({
                knowledge: [
                    {
                        path: 'openspec/changes/**',
                        kind: 'contract',
                        linkedTo: [{ agentId: 'agent-ledger' }],
                    },
                ],
            }),
        ).toContain('isIn');
    });

    it('counts docs per target, not across targets', async () => {
        const docs = Array.from({ length: 12 }, (_, i) => ({
            path: `docs/ledger-${i}.md`,
            kind: 'doc',
            linkedTo: [i % 2 ? { agentId: 'agent-a' } : 'main-review'],
        }));
        expect(await validateConfig({ knowledge: docs })).toBe('[]');
    });

    it('rejects a knowledge link that is neither main-review nor an agent', async () => {
        const flat = await validateConfig({
            knowledge: [
                { path: 'docs/ledger.md', kind: 'doc', linkedTo: ['everyone'] },
            ],
        });
        expect(flat).toContain('isKnowledgeLinkTarget');
    });

    it('rejects an empty allowed prefix, which would allow any command', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({ tools: { cli: [cli({ allowedPrefixes: [''] })] } }),
            ],
        });
        expect(flat).toContain('"property":"allowedPrefixes"');
    });

    it('rejects a prefix that only names the binary, which would allow no call at all', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({
                    tools: { cli: [cli({ allowedPrefixes: ['ledger-lint'] })] },
                }),
            ],
        });
        expect(flat).toContain('"property":"allowedPrefixes"');
        expect(flat).toContain('name a subcommand or flag');
    });

    it('rejects secrets on a CLI that runs project code', async () => {
        const secrets = [{ env: 'LEDGER_TOKEN', ciphertext: 'c' }];
        const flat = await validateConfig({
            customAgents: [
                agent({
                    tools: {
                        cli: [cli({ runsProjectCode: true, secrets })],
                    },
                }),
            ],
        });
        expect(flat).toContain('"property":"secrets"');
        expect(
            await validateConfig({
                customAgents: [
                    agent({
                        tools: {
                            cli: [cli({ runsProjectCode: true, secrets: [] })],
                        },
                    }),
                ],
            }),
        ).toBe('[]');
    });

    it('rejects two agents with the same id', async () => {
        const flat = await validateConfig({
            customAgents: [agent(), agent({ name: 'Ledger reviewer 2' })],
        });
        expect(flat).toContain('uniqueCustomAgentIds');
    });

    it('rejects two agents whose names give the same command name', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent(),
                agent({ id: 'agent-ledger-2', name: 'ledger  REVIEWER' }),
            ],
        });
        expect(flat).toContain('uniqueCustomAgentSlugs');
        expect(flat).toContain(
            'agents \\"Ledger reviewer\\" and \\"ledger  REVIEWER\\" share the command name \\"ledger-reviewer\\"; rename one',
        );
    });

    it('reports a non-string agent name as a validation error, not a crash', async () => {
        const flat = await validateConfig({
            customAgents: [agent({ name: ['Ledger'] }), agent({ id: 'b' })],
        });
        expect(flat).toContain('"property":"name"');
        expect(flat).toContain('isString');
    });

    it('rejects an empty agent id', async () => {
        const flat = await validateConfig({
            customAgents: [agent({ id: '' })],
        });
        expect(flat).toContain('"property":"id"');
    });

    it('rejects two CLIs with the same name on one agent', async () => {
        const flat = await validateConfig({
            customAgents: [
                agent({ tools: { cli: [cli(), cli({ binary: 'other' })] } }),
            ],
        });
        expect(flat).toContain('uniqueCliNames');
        expect(
            await validateConfig({
                customAgents: [
                    agent({
                        tools: { cli: [cli(), cli({ name: 'ledger-fmt' })] },
                    }),
                ],
            }),
        ).toBe('[]');
    });

    it('leaves knowledge links to the save, which knows the agents a directory inherits', async () => {
        // At a directory the repository's agents run too, so a link to one
        // is valid although this payload does not configure it.
        const dto = plainToInstance(CreateOrUpdateCodeReviewParameterDto, {
            organizationAndTeamData: { teamId: 'team-1' },
            repositoryId: 'repo-1',
            directoryId: 'dir-1',
            configValue: {
                customAgents: [agent()],
                knowledge: [
                    {
                        path: 'docs/ledger.md',
                        kind: 'doc',
                        linkedTo: [{ agentId: 'agent-inherited' }],
                    },
                ],
            },
        });
        expect(
            JSON.stringify(
                await validate(dto, {
                    whitelist: true,
                    forbidNonWhitelisted: true,
                }),
            ),
        ).toBe('[]');
    });

    it('accepts the revisions the screen loaded, and nothing else beside them', async () => {
        const validateBody = async (expectedRevisions: unknown) => {
            const dto = plainToInstance(CreateOrUpdateCodeReviewParameterDto, {
                organizationAndTeamData: { teamId: 'team-1' },
                configValue: { customAgents: [agent()] },
                expectedRevisions,
            });
            return JSON.stringify(
                await validate(dto, {
                    whitelist: true,
                    forbidNonWhitelisted: true,
                }),
            );
        };

        expect(
            await validateBody({ customAgents: 'a1b2', knowledge: 'c3d4' }),
        ).toBe('[]');
        expect(await validateBody({ customAgents: 42 })).toContain(
            'customAgents',
        );
        expect(await validateBody({ agents: 'a1b2' })).toContain('agents');
    });
});
