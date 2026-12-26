import { compareAgents } from './agent-changes';
import type { ApplicationReport } from '../domain/application-report';

const repository = { id: '1', platform: 'github', host: 'github.com' };
const scan = {
    uuid: 'scan-2',
    organizationId: 'org',
    repository: { ...repository, name: 'r', fullName: 'o/r' },
    createdAt: '2026-12-19T10:00:00.000Z',
} as any;
const since = (scanId = 'scan-1', at = '2026-12-15T10:00:00.000Z') => ({
    scanId,
    at,
    changes: [],
    notComparable: [],
});
const entry = (
    scanId: string,
    at: string,
    over: Record<string, unknown> = {},
) => ({
    scanId,
    at,
    agents: [] as any[],
    incomplete: false,
    scanner: 2,
    capped: [] as string[],
    // Every class read in full, as a scan with nothing to find records it.
    coverage: Object.fromEntries(
        [
            'instructions',
            'skills',
            'mcp',
            'settings',
            'workflows',
            'catalogs',
        ].map((c) => [c, { found: 0, read: 0 }]),
    ) as Record<string, { found: number; read: number }> | undefined,
    ...over,
});

const report = (agents?: any[], baseline = since()): ApplicationReport =>
    ({
        since: baseline,
        sources: [
            {
                repository: { ...repository, fullName: 'o/r', revision: 'b' },
                packages: [],
                resources: [],
                partial: false,
                ...(agents && { agents }),
            },
        ],
        partial: false,
        catalog: false,
        buckets: [],
    }) as any;

const mcp = (version?: string) => ({
    kind: 'mcp',
    path: '.mcp.json',
    name: 'docs',
    mcp: { command: 'npx', package: 'docs-mcp', ...(version && { version }) },
});

describe('compareAgents', () => {
    it('marks the changes since the report baseline', async () => {
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-1', '2026-12-15T10:00:00.000Z', {
                    agents: [mcp('1.0.0')],
                }),
            ]),
        };
        const r = report([mcp()]);

        await compareAgents(scans, scan, r);

        expect(scans.findAgentHistory).toHaveBeenCalledWith(
            'org',
            repository,
            '2026-12-15T10:00:00.000Z',
            'scan-2',
            3,
        );
        expect(r.sources[0].agentsSince).toEqual({
            scanId: 'scan-1',
            at: '2026-12-15T10:00:00.000Z',
            scanner: 2,
        });
        expect(r.sources[0].agentChanges).toEqual([
            expect.objectContaining({
                change: 'changed',
                details: [{ field: 'version', before: '1.0.0' }],
            }),
        ]);
    });

    it.each([
        [
            'the first MCP server of a repository that had none',
            [],
            [mcp()],
            'added',
        ],
        ['the removal of its last agent file', [mcp()], [], 'removed'],
    ])('reports %s', async (_case, before, after, change) => {
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-1', '2026-12-15T10:00:00.000Z', {
                    agents: before,
                }),
            ]),
        };
        const r = report(after as any[]);

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentChanges).toEqual([
            expect.objectContaining({ change, kind: 'mcp' }),
        ]);
    });

    it('lists no removal when this scan missed agent files, and says so', async () => {
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-1', '2026-12-15T10:00:00.000Z', {
                    agents: [mcp()],
                }),
            ]),
        };
        const r = report([]);
        r.sources[0].agentsIncomplete = true;

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentChanges).toEqual([]);
        expect(r.sources[0].agentsSince?.incomplete).toBe(true);
    });

    it('marks nothing without a report baseline', async () => {
        const scans = { findAgentHistory: jest.fn() };
        const r = report([mcp()]);
        delete (r as any).since;

        await compareAgents(scans, scan, r);

        expect(scans.findAgentHistory).not.toHaveBeenCalled();
        expect(r.sources[0].agentChanges).toBeUndefined();
        expect(r.sources[0].agentsSince).toBeUndefined();
    });

    it('does not look up when the scan read no agent files', async () => {
        const scans = { findAgentHistory: jest.fn() };

        await compareAgents(scans, scan, report());

        expect(scans.findAgentHistory).not.toHaveBeenCalled();
    });

    // Before this change the agents were compared with their own newest
    // scan, which differed from the report's baseline (two "since" per page).
    it('uses the same scan as the report baseline when it read the agents', async () => {
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-a', '2026-12-20T10:00:00.000Z', {
                    agents: [mcp('1.0.0')],
                }),
                entry('scan-b', '2026-12-19T10:00:00.000Z', { agents: [] }),
            ]),
        };
        const r = report([mcp()], since('scan-a', '2026-12-20T10:00:00.000Z'));

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentsSince?.scanId).toBe(r.since!.scanId);
        expect(r.sources[0].agentsSince?.carried).toBeUndefined();
    });

    it('compares only with the baseline, whose incomplete read is named and not replaced', async () => {
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-a', '2026-12-20T10:00:00.000Z', {
                    agents: [mcp('2.0.0')],
                    incomplete: true,
                    coverage: undefined,
                }),
                entry('scan-b', '2026-12-19T10:00:00.000Z', {
                    agents: [mcp('1.0.0')],
                }),
            ]),
        };
        const r = report(
            [
                mcp('2.0.0'),
                { kind: 'skill', path: 'skills/a/SKILL.md', name: 'a' },
            ],
            since('scan-a', '2026-12-20T10:00:00.000Z'),
        );

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentsSince).toEqual({
            scanId: 'scan-a',
            at: '2026-12-20T10:00:00.000Z',
            scanner: 2,
            incomplete: true,
        });
        expect(r.sources[0].agentsSince?.scanId).toBe(r.since!.scanId);
        // Nothing the baseline lacks is called added: no coverage was recorded.
        expect(r.sources[0].agentChanges?.map((c) => c.change)).not.toContain(
            'added',
        );
    });

    it('names agent shapes of a version 1 scan: 93 instruction files absent from it are not added', async () => {
        const files = Array.from({ length: 113 }, (_, i) => ({
            kind: 'instructions',
            path: `pkg${i}/AGENTS.md`,
            digest: 'x',
        }));
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-1', '2026-12-15T10:00:00.000Z', {
                    agents: files.slice(0, 20),
                    scanner: 1,
                    incomplete: true,
                    capped: [],
                    coverage: undefined,
                }),
            ]),
        };
        const r = report(files);

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentsSince).toMatchObject({
            scanner: 1,
            incomplete: true,
        });
        const changes = r.sources[0].agentChanges!;
        expect(changes.filter((c) => c.change === 'added')).toHaveLength(0);
        expect(changes.filter((c) => c.change === 'detected')).toHaveLength(93);
    });

    it('counts a real addition when the baseline read the class in full', async () => {
        const old = { kind: 'instructions', path: 'a/AGENTS.md', digest: 'x' };
        const added = {
            kind: 'instructions',
            path: 'b/AGENTS.md',
            digest: 'x',
        };
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-1', '2026-12-15T10:00:00.000Z', {
                    agents: [old],
                    coverage: { instructions: { found: 1, read: 1 } },
                }),
            ]),
        };
        const r = report([old, added]);

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentChanges).toEqual([
            expect.objectContaining({ change: 'added', path: 'b/AGENTS.md' }),
        ]);
    });

    it('says when the baseline did not include Infrastructure', async () => {
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-1', '2026-12-15T10:00:00.000Z', {
                    agents: undefined,
                    scanner: 1,
                    coverage: undefined,
                    notSelected: true,
                }),
            ]),
        };
        const r = report([mcp()]);
        await compareAgents(scans, scan, r);
        expect(r.sources[0].agentsSince).toMatchObject({
            unavailable: true,
            notSelected: true,
        });
    });

    it('says it could not compare when the baseline recorded no agents and none is in reach', async () => {
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-1', '2026-12-15T10:00:00.000Z', {
                    agents: undefined,
                    scanner: 1,
                    coverage: undefined,
                }),
            ]),
        };
        const r = report([mcp()]);

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentChanges).toBeUndefined();
        expect(r.sources[0].agentsSince).toEqual({
            scanId: 'scan-1',
            at: '2026-12-15T10:00:00.000Z',
            unavailable: true,
            scanner: 1,
        });
    });

    it('reports what an older scanner could not read as newly detected, not added', async () => {
        const skill = {
            kind: 'skill',
            path: 'skills/a/SKILL.md',
            name: 'a',
            digest: 'x',
        };
        const scans = {
            findAgentHistory: jest.fn().mockResolvedValue([
                entry('scan-1', '2026-12-15T10:00:00.000Z', {
                    agents: [],
                    scanner: 1,
                    coverage: undefined,
                }),
            ]),
        };
        const r = report([skill]);

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentChanges).toEqual([
            expect.objectContaining({ change: 'detected' }),
        ]);
    });
});
