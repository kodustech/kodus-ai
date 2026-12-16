import { beforeEach, describe, expect, it, vi } from 'vitest';

// The team's selected repositories (owner/repo), which repository references
// are resolved against.
vi.mock('../api/cockpit.api.js', () => ({
    cockpitApi: {
        listSelectedRepositories: vi.fn().mockResolvedValue([
            { id: 'repo-1', name: 'kodus-ai', full_name: 'acme/kodus-ai' },
            { id: 'repo-2', name: 'docs', full_name: 'acme/docs' },
            { id: 'repo-3', name: 'archived', full_name: 'acme/archived' },
        ]),
    },
}));

vi.mock('../api/custom-agents.api.js', () => ({
    customAgentsApi: {
        getCodeReviewConfig: vi.fn(),
        save: vi.fn(),
        getStatus: vi.fn(),
        startTry: vi.fn(),
        readTry: vi.fn(),
    },
}));

vi.mock('../user-context.service.js', () => ({
    userContextService: { resolve: vi.fn() },
}));

import { ApiError } from '../../types/errors.js';
import type {
    CustomAgent,
    FormattedCodeReviewParameter,
} from '../../types/custom-agents.js';
import { CommandError } from '../../utils/command-errors.js';
import { customAgentsApi } from '../api/custom-agents.api.js';
import {
    agentStatusLine,
    applyAgentInput,
    customAgentsService,
    resolveLevel,
    prepareAgentForSave,
    PLAN_NOT_ALLOWED_MESSAGE,
    STALE_AGENTS_MESSAGE,
} from '../custom-agents.service.js';
import { userContextService } from '../user-context.service.js';

const api = vi.mocked(customAgentsApi);
const resolveUser = vi.mocked(userContextService.resolve);

const agent = (overrides: Partial<CustomAgent> = {}): CustomAgent => ({
    id: 'security',
    name: 'Security reviewer',
    enabled: true,
    instructions: 'Trace untrusted input.',
    scope: { include: ['src/**'] },
    tools: {},
    presentation: {
        tag: { color: '#ef4444' },
        format: 'inline',
        suggestedFix: 'when-confident',
    },
    ...overrides,
});

it('preserves a saved risk trigger when editing an unrelated field', () => {
    const saved = agent({ runWhen: 'risk-found' });
    expect(
        prepareAgentForSave(
            applyAgentInput(saved, { instructions: 'Updated' }),
        ),
    ).toMatchObject({ instructions: 'Updated', runWhen: 'risk-found' });
    expect(
        prepareAgentForSave(applyAgentInput(saved, { runWhen: 'always' }))
            .runWhen,
    ).toBe('always');
    expect(() => applyAgentInput(saved, { runWhen: 'other' })).toThrow(
        /--run-when/,
    );
});

it('sets, keeps and clears pull-request conditions (#2974)', () => {
    const saved = agent();
    const withTicket = prepareAgentForSave(
        applyAgentInput(saved, {
            prConditions: [
                'title-or-description contains PF-, PF',
                'label IS-ONE-OF bug,hotfix',
            ],
        }),
    );
    expect(withTicket.prConditions).toEqual([
        {
            field: 'title-or-description',
            operator: 'contains',
            values: ['PF-', 'PF'],
        },
        { field: 'label', operator: 'is-one-of', values: ['bug', 'hotfix'] },
    ]);
    // Editing another field keeps the conditions a web save wrote.
    expect(
        prepareAgentForSave(
            applyAgentInput(withTicket, { instructions: 'Updated' }),
        ).prConditions,
    ).toEqual(withTicket.prConditions);
    expect(
        prepareAgentForSave(
            applyAgentInput(withTicket, { clearPrConditions: true }),
        ),
    ).not.toHaveProperty('prConditions');
});

it('refuses conditions together with --run-when risk-found', () => {
    const message =
        'An agent runs on pull requests that meet its conditions or when risk is found, not both. Pass --clear-pr-conditions or --run-when always.';
    expect(() =>
        applyAgentInput(agent(), {
            runWhen: 'risk-found',
            prConditions: ['title contains PF-'],
        }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT', message }));
    const ticketAgent = applyAgentInput(agent(), {
        prConditions: ['title contains PF-'],
    });
    expect(() =>
        applyAgentInput(ticketAgent, { runWhen: 'risk-found' }),
    ).toThrow(expect.objectContaining({ code: 'INVALID_INPUT', message }));
    expect(
        applyAgentInput(ticketAgent, {
            runWhen: 'risk-found',
            clearPrConditions: true,
        }),
    ).toEqual(agent({ runWhen: 'risk-found' }));
});

it('refuses a pull-request condition it cannot match', () => {
    const usage =
        'Use "<field> <operator> <value>[,<value>…]", e.g. "title-or-description contains PROJ-" or "label is-one-of bug,hotfix".';
    const cases: [string, string][] = [
        ['title contains', `Invalid --pr-condition 'title contains'. ${usage}`],
        [
            'author contains x',
            "Invalid --pr-condition field 'author'. Use one of: title, description, title-or-description, branch, label.",
        ],
        [
            'label contains bug',
            "Invalid --pr-condition operator for label 'contains'. Use one of: is-one-of.",
        ],
        [
            'branch is-one-of fix/',
            "Invalid --pr-condition operator for branch 'is-one-of'. Use one of: contains, starts-with.",
        ],
        [
            'title contains ,',
            `Invalid --pr-condition 'title contains ,': no value. ${usage}`,
        ],
    ];
    for (const [raw, message] of cases) {
        expect(() => applyAgentInput(agent(), { prConditions: [raw] })).toThrow(
            expect.objectContaining({ code: 'INVALID_INPUT', message }),
        );
    }
});

function config(): FormattedCodeReviewParameter {
    return {
        configValue: {
            configs: {
                customAgents: { value: [agent()], level: 'global' },
                knowledge: {
                    value: [
                        {
                            path: '.agents/skills/owasp',
                            kind: 'skill',
                            linkedTo: [{ agentId: 'security' }],
                        },
                    ],
                    level: 'global',
                },
            },
            customAgentsRevision: 'rev-global',
            knowledgeRevision: 'krev-global',
            repositories: [
                {
                    id: 'repo-1',
                    name: 'kodus-ai',
                    configs: {
                        customAgents: { value: [agent()], level: 'global' },
                    },
                    customAgentsRevision: 'rev-repo',
                    knowledgeRevision: 'krev-repo',
                    directories: [
                        {
                            id: 'dir-1',
                            folders: [{ path: '/apps/web' }],
                            configs: {
                                customAgents: {
                                    value: [agent()],
                                    level: 'repository',
                                },
                            },
                            customAgentsRevision: 'rev-dir',
                        },
                    ],
                },
            ],
        },
    };
}

// What the config reads back after a save that went through: every list's
// fingerprint changed. A save the plan left out reads back the same ones.
function saved<T>(value: T): T {
    return JSON.parse(
        JSON.stringify(value).replace(
            /"(customAgentsRevision|knowledgeRevision)":"([^"]*)"/g,
            '"$1":"$2-saved"',
        ),
    );
}

describe('customAgentsService', () => {
    beforeEach(() => {
        vi.clearAllMocks();
        resolveUser.mockResolvedValue({
            accessToken: 'eyJ.user.token',
            organizationId: 'org-1',
            teamId: 'team-1',
            teamName: 'Core',
        });
        // mockReset: a test that never read the config must not leave its
        // queued first answer to the next one.
        api.getCodeReviewConfig
            .mockReset()
            .mockResolvedValueOnce(config())
            .mockResolvedValue(saved(config()));
        api.save.mockResolvedValue({});
    });

    it('rejects a team key with the login hint', async () => {
        resolveUser.mockRejectedValue(
            new CommandError(
                'AUTH_REQUIRED',
                'Custom agents requires a logged-in user. Run: kodus auth login (team keys do not cover this command yet).',
            ),
        );

        await expect(customAgentsService.list({})).rejects.toMatchObject({
            code: 'AUTH_REQUIRED',
        });
        expect(api.getCodeReviewConfig).not.toHaveBeenCalled();
    });

    it('does not read an unchanged list as the plan dropping it', async () => {
        // Same content (instructions set to what is stored): the API keeps
        // the same fingerprint, which is a no-op, not a plan refusal.
        api.getCodeReviewConfig.mockReset().mockResolvedValue(config());

        await expect(
            customAgentsService.update(
                'security',
                { instructions: 'Trace untrusted input.' },
                {},
            ),
        ).resolves.toBeDefined();
    });

    it('fails when the plan left the agents out of the save', async () => {
        // The API answers success but writes nothing: the list reads back
        // with the same fingerprint.
        api.getCodeReviewConfig.mockReset().mockResolvedValue(config());

        await expect(
            customAgentsService.create(
                { name: 'Data contracts', instructions: 'Check schemas.' },
                { repo: 'kodus-ai' },
            ),
        ).rejects.toMatchObject({
            code: 'API_REQUEST_FAILED',
            message: PLAN_NOT_ALLOWED_MESSAGE,
        });
        expect(api.save).toHaveBeenCalledTimes(1);
    });

    it('creates a turned-off agent at the repository with the list revision', async () => {
        const result = await customAgentsService.create(
            {
                name: 'Data contracts',
                instructions: 'Check schema changes.',
                include: ['migrations/**'],
            },
            { repo: 'kodus-ai' },
        );

        expect(api.save).toHaveBeenCalledWith('eyJ.user.token', {
            configValue: {
                customAgents: [
                    agent(),
                    {
                        id: 'data-contracts',
                        name: 'Data contracts',
                        enabled: false,
                        instructions: 'Check schema changes.',
                        scope: { include: ['migrations/**'] },
                        tools: {},
                        presentation: {
                            tag: { color: '#a855f7' },
                            format: 'inline',
                            suggestedFix: 'when-confident',
                        },
                    },
                ],
            },
            organizationAndTeamData: { teamId: 'team-1' },
            repositoryId: 'repo-1',
            directoryId: undefined,
            expectedRevisions: { customAgents: 'rev-repo' },
        });
        // The repository read the global list: saving gives it its own.
        expect(result.note).toContain('now has its own agents list');
    });

    it('refuses a name whose @kody -v command another agent uses', async () => {
        await expect(
            customAgentsService.create({ name: 'security  reviewer' }, {}),
        ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        expect(api.save).not.toHaveBeenCalled();
    });

    it('updates only the fields passed and links a skill', async () => {
        await customAgentsService.update(
            'Security reviewer',
            {
                minSeverity: 'high',
                linkDocs: ['docs/threat-model.md'],
            },
            {},
        );

        const body = api.save.mock.calls[0][1];
        expect(body.repositoryId).toBeUndefined();
        expect(body.configValue.customAgents?.[0]).toMatchObject({
            id: 'security',
            instructions: 'Trace untrusted input.',
            presentation: { minSeverity: 'high' },
        });
        expect(body.configValue.knowledge).toEqual([
            {
                path: '.agents/skills/owasp',
                kind: 'skill',
                linkedTo: [{ agentId: 'security' }],
            },
            {
                path: 'docs/threat-model.md',
                kind: 'doc',
                linkedTo: [{ agentId: 'security' }],
            },
        ]);
        expect(body.expectedRevisions).toEqual({
            customAgents: 'rev-global',
            knowledge: 'krev-global',
        });
    });

    it('links a spec pattern to the agent (#2921)', async () => {
        await customAgentsService.update(
            'Security reviewer',
            { linkSpecs: ['openspec/changes/**'] },
            {},
        );

        expect(api.save.mock.calls[0][1].configValue.knowledge).toEqual([
            {
                path: '.agents/skills/owasp',
                kind: 'skill',
                linkedTo: [{ agentId: 'security' }],
            },
            {
                path: 'openspec/changes/**',
                kind: 'spec',
                linkedTo: [{ agentId: 'security' }],
            },
        ]);
    });

    it.each(['disable', 'update'])(
        '%s preserves the conditions of other agents at the same level (#2974)',
        async (command) => {
            const current = config();
            const sibling = agent({
                id: 'triage',
                name: 'Triage',
                prConditions: [
                    { field: 'label', operator: 'is-one-of', values: ['bug'] },
                ],
            });
            current.configValue.configs!.customAgents!.value!.push(sibling);
            let persisted = JSON.stringify(current);
            api.getCodeReviewConfig
                .mockReset()
                .mockImplementation(async () => JSON.parse(persisted));
            api.save.mockImplementationOnce(async (_, body) => {
                const next = saved(current);
                next.configValue.configs!.customAgents!.value =
                    body.configValue.customAgents;
                persisted = JSON.stringify(next);
                return {};
            });

            if (command === 'disable') {
                await customAgentsService.setEnabled('security', false, {});
            } else {
                await customAgentsService.update(
                    'security',
                    { instructions: 'Review authentication.' },
                    {},
                );
            }

            expect(api.save).toHaveBeenCalledTimes(1);
            const reloaded = await customAgentsService.list({});
            expect(
                reloaded.agents.find((agent) => agent.id === sibling.id)
                    ?.prConditions,
            ).toEqual(sibling.prConditions);
        },
    );

    it('turns an agent off', async () => {
        await customAgentsService.setEnabled('security', false, {});

        const body = api.save.mock.calls[0][1];
        expect(body.configValue.customAgents?.[0].enabled).toBe(false);
        expect(body.configValue.knowledge).toBeUndefined();
    });

    it('deletes an agent with its knowledge links', async () => {
        const result = await customAgentsService.delete('security', {});

        const body = api.save.mock.calls[0][1];
        expect(body.configValue.customAgents).toEqual([]);
        expect(body.configValue.knowledge).toEqual([
            { path: '.agents/skills/owasp', kind: 'skill', linkedTo: [] },
        ]);
        expect(result.deletedAgentId).toBe('security');
    });

    it("won't change the repository's agent from a directory", async () => {
        await expect(
            customAgentsService.update(
                'security',
                { enabled: false },
                { repo: 'repo-1', directory: 'apps/web' },
            ),
        ).rejects.toMatchObject({
            code: 'INVALID_INPUT',
            message: expect.stringContaining('belongs to the repository'),
        });
    });

    it('fails without writing when someone else saved the agents first', async () => {
        api.save.mockRejectedValue(new ApiError(409, 'stale'));

        await expect(
            customAgentsService.setEnabled('security', false, {}),
        ).rejects.toMatchObject({ message: STALE_AGENTS_MESSAGE });
        expect(api.save).toHaveBeenCalledTimes(1);
    });

    it('returns the centralized pull request a save opened', async () => {
        api.save.mockResolvedValue({
            mode: 'centralized-pr',
            prUrl: 'https://github.com/acme/config/pull/7',
        });

        const result = await customAgentsService.setEnabled(
            'security',
            true,
            {},
        );

        expect(result.centralized?.prUrl).toBe(
            'https://github.com/acme/config/pull/7',
        );
    });

    it('lists agents with their repository status', async () => {
        api.getStatus.mockResolvedValue({
            windowDays: 30,
            agents: [
                { agentId: 'security', pullRequests: 3, posted: 5, dropped: 1 },
            ],
        });

        const result = await customAgentsService.list({ repo: 'kodus-ai' });

        expect(api.getStatus).toHaveBeenCalledWith('eyJ.user.token', {
            teamId: 'team-1',
            repositoryId: 'repo-1',
        });
        expect(result.agents[0]).toMatchObject({
            id: 'security',
            status: { posted: 5 },
        });
    });

    it('reports usage as unavailable when the status read fails', async () => {
        api.getStatus.mockRejectedValue(new Error('503'));

        const result = await customAgentsService.list({ repo: 'kodus-ai' });

        expect(result.usageUnavailable).toBe(true);
        expect(
            agentStatusLine(
                result.agents[0],
                result.agents[0].status,
                result.windowDays,
                true,
                result.usageUnavailable,
            ),
        ).toContain('usage unavailable');
    });

    it('stops polling a run that never finishes', async () => {
        api.startTry.mockResolvedValue({ runId: 'run-1', status: 'running' });
        api.readTry.mockResolvedValue({ runId: 'run-1', status: 'running' });
        const wait = vi.fn().mockResolvedValue(undefined);

        await expect(
            customAgentsService.tryAgent(
                'security',
                'https://github.com/acme/app/pull/1',
                { repo: 'kodus-ai' },
                { wait, pollIntervalMs: 1000, maxWaitMs: 3000 },
            ),
        ).rejects.toMatchObject({
            code: 'API_REQUEST_FAILED',
            message: expect.stringContaining('did not finish'),
        });
        expect(api.readTry).toHaveBeenCalledTimes(3);
    });

    it('fails a run that is done without a result', async () => {
        api.startTry.mockResolvedValue({ runId: 'run-1', status: 'running' });
        api.readTry.mockResolvedValue({ runId: 'run-1', status: 'done' });
        const wait = vi.fn().mockResolvedValue(undefined);

        await expect(
            customAgentsService.tryAgent(
                'security',
                'https://github.com/acme/app/pull/1',
                { repo: 'kodus-ai' },
                { wait },
            ),
        ).rejects.toMatchObject({
            message: expect.stringContaining('without a result'),
        });
        expect(api.readTry).toHaveBeenCalledTimes(1);
    });

    it('polls a try run until it is done', async () => {
        const trace = {
            status: 'completed' as const,
            skillsOpened: [],
            toolCalls: [],
            findings: [],
        };
        api.startTry.mockResolvedValue({ runId: 'run-1', status: 'running' });
        api.readTry
            .mockResolvedValueOnce({ runId: 'run-1', status: 'running' })
            .mockResolvedValueOnce({
                runId: 'run-1',
                status: 'done',
                result: trace,
            });
        const wait = vi.fn().mockResolvedValue(undefined);

        const result = await customAgentsService.tryAgent(
            'security',
            'https://github.com/acme/app/pull/1',
            { repo: 'kodus-ai' },
            { wait },
        );

        expect(api.startTry).toHaveBeenCalledWith(
            'eyJ.user.token',
            expect.objectContaining({
                teamId: 'team-1',
                repositoryId: 'repo-1',
                prUrl: 'https://github.com/acme/app/pull/1',
                agent: expect.objectContaining({ id: 'security' }),
            }),
        );
        expect(api.readTry).toHaveBeenCalledTimes(2);
        expect(api.readTry).toHaveBeenCalledWith('eyJ.user.token', 'run-1', {
            teamId: 'team-1',
            repositoryId: 'repo-1',
        });
        expect(wait).toHaveBeenCalledTimes(2);
        expect(result.trace).toBe(trace);
    });

    it('needs a repository to try an agent', async () => {
        await expect(
            customAgentsService.tryAgent('security', 'https://x/pull/1', {}),
        ).rejects.toMatchObject({ code: 'INVALID_INPUT' });
        expect(api.startTry).not.toHaveBeenCalled();
    });
});

describe('resolveLevel', () => {
    it('at a directory, owns nothing until it saves its own list', () => {
        const view = resolveLevel(config(), {
            repo: 'kodus-ai',
            directory: './apps/web/',
        });

        expect(view.level).toBe('directory');
        expect(view.directoryId).toBe('dir-1');
        expect(view.agents).toEqual([]);
        expect(view.inheritedAgents.map((a) => a.id)).toEqual(['security']);
        expect(view.effectiveAgents.map((a) => a.id)).toEqual(['security']);
        expect(view.revisions.customAgents).toBe('rev-dir');
    });

    it('names the configured repositories when one is unknown', () => {
        expect(() => resolveLevel(config(), { repo: 'nope' })).toThrow(
            /Configured: kodus-ai/,
        );
    });
});
