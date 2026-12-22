import {
    ActionType,
    ConfigLevel,
} from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';

import { CodeReviewConfigLogHandler } from './codeReviewConfigLog.handler';

const agent = (overrides: Record<string, unknown> = {}) => ({
    id: 'a1',
    name: 'Architecture',
    enabled: true,
    instructions: 'SECRET INSTRUCTIONS TEXT',
    scope: { include: ['src/**'] },
    tools: {},
    presentation: { tag: { color: '#000' } },
    ...overrides,
});

describe('CodeReviewConfigLogHandler — custom agents', () => {
    let saveLogEntry: jest.Mock;
    let handler: CodeReviewConfigLogHandler;

    const log = async (oldAgents: unknown[], newAgents: unknown[]) => {
        await handler.logCodeReviewConfig({
            organizationAndTeamData: { organizationId: 'org-1', teamId: 't1' },
            userInfo: { userId: 'u1', userEmail: 'dev@acme.io' },
            actionType: ActionType.EDIT,
            oldConfig: { customAgents: oldAgents },
            newConfig: { customAgents: newAgents },
        } as any);
        return saveLogEntry.mock.calls[0]?.[0]?.changedData ?? [];
    };

    beforeEach(() => {
        saveLogEntry = jest.fn();
        handler = new CodeReviewConfigLogHandler({ saveLogEntry } as any);
    });

    it('logs an added agent by name', async () => {
        const [entry] = await log([], [agent()]);

        expect(entry).toEqual({
            actionDescription: 'Custom Agent Added',
            previousValue: null,
            currentValue: { id: 'a1', name: 'Architecture', enabled: true },
            description: 'User dev@acme.io added custom agent "Architecture"',
        });
    });

    it('logs a removed agent by name', async () => {
        const [entry] = await log([agent()], []);

        expect(entry.actionDescription).toBe('Custom Agent Removed');
        expect(entry.description).toBe(
            'User dev@acme.io removed custom agent "Architecture"',
        );
        expect(entry.currentValue).toBeNull();
    });

    it.each([
        [false, 'Custom Agent Disabled', 'disabled'],
        [true, 'Custom Agent Enabled', 'enabled'],
    ])(
        'logs an agent switched to enabled=%s',
        async (enabled, actionDescription, verb) => {
            const [entry] = await log(
                [agent({ enabled: !enabled })],
                [agent({ enabled })],
            );

            expect(entry.actionDescription).toBe(actionDescription);
            expect(entry.description).toBe(
                `User dev@acme.io ${verb} custom agent "Architecture"`,
            );
        },
    );

    it('logs an edit by the fields that changed, without their contents', async () => {
        const changed = await log(
            [agent()],
            [
                agent({
                    name: 'Arch',
                    instructions: 'NEW SECRET INSTRUCTIONS',
                    scope: { include: ['lib/**'] },
                }),
            ],
        );

        expect(changed).toHaveLength(1);
        expect(changed[0].actionDescription).toBe('Custom Agent Edited');
        expect(changed[0].description).toBe(
            'User dev@acme.io edited custom agent "Arch": renamed it from "Architecture"; changed instructions, scope',
        );
        expect(JSON.stringify(changed)).not.toMatch(/SECRET INSTRUCTIONS/);
    });

    it('names only the field that changed when the request carries explicit undefined keys', async () => {
        // What class-transformer hands the handler: absent optional fields
        // set to `undefined`, which the stored config does not have.
        const fromRequest = agent({
            scope: { include: ['src/**'], exclude: undefined },
            tools: { mcp: undefined, cli: undefined },
            presentation: { tag: { color: '#000' }, minSeverity: 'low' },
        });

        const [entry] = await log([agent()], [fromRequest]);

        expect(entry.description).toBe(
            'User dev@acme.io edited custom agent "Architecture": changed presentation',
        );
    });

    it('writes nothing when the agents did not change', async () => {
        await log([agent({ level: 'global' })], [agent()]);

        expect(saveLogEntry).not.toHaveBeenCalled();
    });

    it('logs one entry per agent', async () => {
        const changed = await log(
            [agent(), agent({ id: 'a2', name: 'Security' })],
            [agent({ enabled: false }), agent({ id: 'a3', name: 'Docs' })],
        );

        expect(changed.map((c) => c.actionDescription)).toEqual([
            'Custom Agent Disabled',
            'Custom Agent Added',
            'Custom Agent Removed',
        ]);
    });

    describe("at a directory, whose agents add to the repository's", () => {
        const security = agent({ id: 's', name: 'Security' });
        const arch = agent({ id: 'r', name: 'Arch' });
        const frontend = agent({ id: 'f', name: 'Frontend' });
        const logAtDirectory = async (
            oldConfig: Record<string, unknown>,
            newConfig: Record<string, unknown>,
        ) => {
            await handler.logCodeReviewConfig({
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 't1',
                },
                userInfo: { userId: 'u1', userEmail: 'dev@acme.io' },
                actionType: ActionType.EDIT,
                configLevel: ConfigLevel.DIRECTORY,
                directory: { id: 'd1', path: 'src/web' },
                parentConfig: { customAgents: [security, arch] },
                oldConfig,
                newConfig,
            } as any);
            return (saveLogEntry.mock.calls[0]?.[0]?.changedData ?? []).map(
                (e: { description: string }) => e.description,
            );
        };

        it('logs only the agent the directory added', async () => {
            expect(
                await logAtDirectory({}, { customAgents: [frontend] }),
            ).toEqual(['User dev@acme.io added custom agent "Frontend"']);
        });

        it('never logs an agent\'s instructions, inherited or its own', async () => {
            await logAtDirectory(
                {},
                { customAgents: [frontend, { ...security, enabled: false }] },
            );

            expect(
                JSON.stringify(saveLogEntry.mock.calls[0]?.[0]?.changedData),
            ).not.toMatch(/SECRET INSTRUCTIONS/);
        });

        it('logs only the inherited agent the directory turned off', async () => {
            expect(
                await logAtDirectory(
                    {},
                    { customAgents: [{ ...security, enabled: false }] },
                ),
            ).toEqual(['User dev@acme.io disabled custom agent "Security"']);
        });
    });
});
