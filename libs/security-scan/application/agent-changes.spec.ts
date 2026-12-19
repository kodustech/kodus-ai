import { compareAgents } from './agent-changes';
import type { ApplicationReport } from '../domain/application-report';

const repository = { id: '1', platform: 'github', host: 'github.com' };
const scan = {
    uuid: 'scan-2',
    organizationId: 'org',
    repository: { ...repository, name: 'r', fullName: 'o/r' },
    createdAt: '2026-12-19T10:00:00.000Z',
} as any;

const report = (agents?: any[]): ApplicationReport =>
    ({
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
    it('marks the changes since the last scan that recorded agents', async () => {
        const scans = {
            findPreviousAgents: jest.fn().mockResolvedValue({
                scanId: 'scan-1',
                at: '2026-12-15T10:00:00.000Z',
                agents: [mcp('1.0.0')],
                incomplete: false,
            }),
        };
        const r = report([mcp()]);

        await compareAgents(scans, scan, r);

        expect(scans.findPreviousAgents).toHaveBeenCalledWith(
            'org',
            repository,
            scan.createdAt,
            'scan-2',
        );
        expect(r.sources[0].agentsSince).toEqual({
            scanId: 'scan-1',
            at: '2026-12-15T10:00:00.000Z',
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
            findPreviousAgents: jest.fn().mockResolvedValue({
                scanId: 'scan-1',
                at: '2026-12-15T10:00:00.000Z',
                agents: before,
                incomplete: false,
            }),
        };
        const r = report(after as any[]);

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentChanges).toEqual([
            expect.objectContaining({ change, kind: 'mcp' }),
        ]);
    });

    it('lists no removal when either scan missed agent files, and says so', async () => {
        const scans = {
            findPreviousAgents: jest.fn().mockResolvedValue({
                scanId: 'scan-1',
                at: '2026-12-15T10:00:00.000Z',
                agents: [mcp()],
                incomplete: false,
            }),
        };
        const r = report([]);
        r.sources[0].agentsIncomplete = true;

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentChanges).toEqual([]);
        expect(r.sources[0].agentsSince?.incomplete).toBe(true);
    });

    it('marks nothing on a first inventory', async () => {
        const scans = { findPreviousAgents: jest.fn().mockResolvedValue(null) };
        const r = report([mcp()]);

        await compareAgents(scans, scan, r);

        expect(r.sources[0].agentChanges).toBeUndefined();
        expect(r.sources[0].agentsSince).toBeUndefined();
    });

    it('does not look up when the scan read no agent files', async () => {
        const scans = { findPreviousAgents: jest.fn() };

        await compareAgents(scans, scan, report());

        expect(scans.findPreviousAgents).not.toHaveBeenCalled();
    });
});
