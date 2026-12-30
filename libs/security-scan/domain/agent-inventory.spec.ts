import {
    AGENT_CLASS_INTRODUCED,
    AGENT_SCANNER_VERSION,
    agentChanges,
    agentEntries,
    agentPatternHash,
    type AgentEntry,
} from './agent-inventory';
import { inventory } from './application-report';

const MARKER = 'kodus-marker-must-not-leak';

const mcpJson = (servers: Record<string, unknown>) =>
    JSON.stringify({ mcpServers: servers }, null, 2);

describe('agentEntries', () => {
    it('lists each MCP server with package, version, address origin and variable names only', () => {
        const [docs, remote] = agentEntries(
            '.mcp.json',
            mcpJson({
                'docs-search': {
                    command: 'npx',
                    args: ['-y', '@acme/docs-mcp@1.2.0'],
                    env: { DB_URL: MARKER, API_TOKEN: MARKER },
                },
                'remote': {
                    url: `https://user:${MARKER}@mcp.example.com:8443/sse?token=${MARKER}`,
                    headers: { Authorization: `Bearer ${MARKER}` },
                },
            }),
        );

        expect(docs).toEqual({
            kind: 'mcp',
            path: '.mcp.json',
            name: 'docs-search',
            mcp: {
                command: 'npx',
                package: '@acme/docs-mcp',
                version: '1.2.0',
                env: ['API_TOKEN', 'DB_URL'],
            },
        });
        expect(remote.mcp).toEqual({
            url: 'https://mcp.example.com:8443',
            headers: ['Authorization'],
        });
        expect(JSON.stringify([docs, remote])).not.toContain(MARKER);
    });

    it('reads a python runner pin and an unpinned package', () => {
        const [py, bare] = agentEntries(
            '.cursor/mcp.json',
            mcpJson({
                py: { command: 'uvx', args: ['mcp-server-git==0.6.2'] },
                bare: { command: 'npx', args: ['-y', 'some-mcp'] },
            }),
        );
        expect(py.mcp).toMatchObject({
            package: 'mcp-server-git',
            version: '0.6.2',
        });
        expect(bare.mcp).toMatchObject({ package: 'some-mcp' });
        expect(bare.mcp?.version).toBeUndefined();
    });

    it('keeps a digest of instructions and skills, never their text', () => {
        const body = `Run this: ${MARKER}`;
        const [instructions] = agentEntries('CLAUDE.md', body);
        const [skill] = agentEntries('.claude/skills/release/SKILL.md', body);
        const [command] = agentEntries('.claude/commands/ship.md', body);
        const [sub] = agentEntries('.claude/agents/reviewer.md', body);

        expect(instructions).toMatchObject({ kind: 'instructions' });
        expect(skill).toMatchObject({ kind: 'skill', name: 'release' });
        expect(command).toMatchObject({ kind: 'command', name: 'ship' });
        expect(sub).toMatchObject({ kind: 'subagent', name: 'reviewer' });
        expect(instructions.digest).toMatch(/^[0-9a-f]{16}$/);
        expect(
            JSON.stringify([instructions, skill, command, sub]),
        ).not.toContain(MARKER);
    });

    it('counts settings without copying the allowed commands', () => {
        const [settings] = agentEntries(
            '.claude/settings.json',
            JSON.stringify({
                permissions: {
                    allow: [`Bash(echo ${MARKER})`, 'Read'],
                    defaultMode: 'bypassPermissions',
                },
                hooks: { PreToolUse: [], PostToolUse: [] },
            }),
        );
        expect(settings).toEqual({
            kind: 'settings',
            path: '.claude/settings.json',
            settings: {
                hooks: ['PostToolUse', 'PreToolUse'],
                allow: 2,
                bypass: true,
            },
        });
    });

    it('lists a workflow only for the jobs that start an agent', () => {
        const body = [
            'on: issue_comment',
            'jobs:',
            '  build:',
            '    steps:',
            '      - run: pnpm test',
            '  triage:',
            '    steps:',
            '      - uses: anthropics/claude-code-action@v1',
        ].join('\n');
        expect(agentEntries('.github/workflows/ai.yml', body)).toEqual([
            {
                kind: 'workflow',
                path: '.github/workflows/ai.yml',
                workflow: { jobs: ['triage'] },
            },
        ]);
        expect(
            agentEntries(
                '.github/workflows/ci.yml',
                'on: push\njobs:\n  build:\n    steps:\n      - run: pnpm test',
            ),
        ).toEqual([]);
    });

    it('says a file that does not parse is unknown, not empty', () => {
        expect(agentEntries('.mcp.json', '{ not json')).toBeNull();
        expect(agentEntries('.mcp.json', '{}')).toEqual([]);
    });
});

describe('agentChanges', () => {
    const server = (
        over: Partial<NonNullable<AgentEntry['mcp']>> = {},
    ): AgentEntry => ({
        kind: 'mcp',
        path: '.mcp.json',
        name: 'docs-search',
        mcp: {
            command: 'npx',
            package: '@acme/docs-mcp',
            version: '1.2.0',
            ...over,
        },
    });

    it('reports a lost version pin and a new variable, field by field', () => {
        const changes = agentChanges(
            [server()],
            [server({ version: undefined, env: ['DB_URL'] })],
        );
        expect(changes).toEqual([
            {
                change: 'changed',
                kind: 'mcp',
                path: '.mcp.json',
                name: 'docs-search',
                details: [
                    { field: 'version', before: '1.2.0' },
                    { field: 'env', after: 'DB_URL' },
                ],
            },
        ]);
    });

    it('reports added and removed entries, and nothing when nothing changed', () => {
        const skill: AgentEntry = {
            kind: 'skill',
            path: '.claude/skills/release/SKILL.md',
            name: 'release',
            digest: 'a'.repeat(16),
        };
        expect(agentChanges([server()], [server()])).toEqual([]);
        expect(agentChanges([server()], [skill])).toEqual([
            {
                change: 'added',
                kind: 'skill',
                path: skill.path,
                name: 'release',
            },
            {
                change: 'removed',
                kind: 'mcp',
                path: '.mcp.json',
                name: 'docs-search',
            },
        ]);
    });

    it('says a skill changed without saying how', () => {
        const skill = (digest: string): AgentEntry => ({
            kind: 'skill',
            path: '.claude/skills/release/SKILL.md',
            name: 'release',
            digest,
        });
        expect(
            agentChanges([skill('a'.repeat(16))], [skill('b'.repeat(16))]),
        ).toEqual([
            {
                change: 'changed',
                kind: 'skill',
                path: '.claude/skills/release/SKILL.md',
                name: 'release',
                details: [{ field: 'content' }],
            },
        ]);
    });
});

describe('agentChanges with a list that missed files', () => {
    it('reports no removal, only what it can see', () => {
        const mcp: AgentEntry = { kind: 'mcp', path: '.mcp.json', name: 'a' };
        const skill: AgentEntry = {
            kind: 'skill',
            path: '.claude/skills/s/SKILL.md',
            name: 's',
            digest: 'a'.repeat(16),
        };
        expect(agentChanges([mcp], [skill], true)).toEqual([
            expect.objectContaining({ change: 'added', kind: 'skill' }),
        ]);
    });
});

describe('inventory', () => {
    it('marks the list incomplete when an agent file does not parse', () => {
        const source = inventory(
            {
                id: '1',
                host: 'github.com',
                fullName: 'o/r',
                revision: 'a',
            } as any,
            new Map([['.mcp.json', '{ not json']]),
            new Map(),
        );
        expect(source.agentsIncomplete).toBe(true);
    });

    it('records the agents a repository declares on its source', () => {
        const source = inventory(
            {
                id: '1',
                platform: 'github',
                host: 'github.com',
                fullName: 'o/r',
                revision: 'abc',
            } as any,
            new Map([
                [
                    '.mcp.json',
                    mcpJson({
                        git: {
                            command: 'uvx',
                            args: ['mcp-server-git==0.6.2'],
                        },
                    }),
                ],
                ['AGENTS.md', 'be nice'],
            ]),
            new Map(),
        );
        expect(source.agents?.map((a) => a.kind).sort()).toEqual([
            'instructions',
            'mcp',
        ]);
    });
});

describe('what a skill may do without asking', () => {
    const skill = (tools: string) =>
        agentEntries(
            '.claude/skills/explain/SKILL.md',
            `---\nname: explain\ndescription: Explains code. ${MARKER}\nallowed-tools: ${tools}\n---\nBody.\n`,
        )![0];

    it('records the kinds of pre-approved tools, in our words only', () => {
        const entry = skill(
            'Read Bash(*) WebFetch Bash(git push:*) Bash(npm install:*) Edit(.claude/**)',
        );
        expect(entry.grants).toEqual([
            'any shell',
            'network',
            'push or deploy',
            'install',
            'agent setup',
        ]);
        expect(JSON.stringify(entry)).not.toContain(MARKER);
        expect(skill('Read Grep Edit').grants).toEqual([]);
    });

    it('reports a skill that gained network access since the last scan', () => {
        const before = skill('Read Grep');
        const after = skill('Read Grep WebFetch');
        expect(agentChanges([before], [after])).toEqual([
            expect.objectContaining({
                change: 'changed',
                name: 'explain',
                details: expect.arrayContaining([
                    { field: 'grants', before: 'nothing', after: 'network' },
                ]),
            }),
        ]);
    });

    it('does not report grants against a scan recorded before they were read', () => {
        const after = skill('Read WebFetch');
        const { grants: _, ...recordedEarlier } = after;
        expect(agentChanges([recordedEarlier], [after])).toEqual([]);
    });
});

describe('what a newer scanner reads is newly detected, not added', () => {
    const skill = (path: string): AgentEntry => ({
        kind: 'skill',
        path,
        name: 'a',
        digest: 'x',
    });

    it('reports a skill outside a dot directory as detected for a version 1 scan, added for version 2', () => {
        const after = [skill('skills/a/SKILL.md')];
        expect(agentChanges([], after, false, { earlierVersion: 1 })).toEqual([
            expect.objectContaining({ change: 'detected' }),
        ]);
        expect(
            agentChanges([], after, false, {
                earlierVersion: 2,
                earlierCoverage: { skills: { found: 3, read: 3 } },
            }),
        ).toEqual([expect.objectContaining({ change: 'added' })]);
        // Without a context, as before: added.
        expect(agentChanges([], after)).toEqual([
            expect.objectContaining({ change: 'added' }),
        ]);
    });

    it('keeps a skill version 1 could read as added', () => {
        expect(
            agentChanges([], [skill('.claude/skills/a/SKILL.md')], false, {
                earlierVersion: 1,
                earlierCoverage: { skills: { found: 1, read: 1 } },
            }),
        ).toEqual([expect.objectContaining({ change: 'added' })]);
    });

    it('reports an instruction file as detected only when the earlier scan was capped', () => {
        const after: AgentEntry[] = [
            { kind: 'instructions', path: 'a/AGENTS.md', digest: 'x' },
        ];
        expect(
            agentChanges([], after, false, {
                earlierVersion: 1,
                earlierCapped: ['instructions'],
            }),
        ).toEqual([expect.objectContaining({ change: 'detected' })]);
        expect(
            agentChanges([], after, false, {
                earlierVersion: 1,
                earlierCoverage: { instructions: { found: 1, read: 1 } },
            }),
        ).toEqual([expect.objectContaining({ change: 'added' })]);
    });

    it('lists real changes before first sights', () => {
        const out = agentChanges(
            [],
            [
                skill('skills/a/SKILL.md'),
                { kind: 'mcp', path: '.mcp.json', name: 'x', mcp: {} },
            ],
            false,
            {
                earlierVersion: 1,
                earlierCoverage: { mcp: { found: 0, read: 0 } },
            },
        );
        expect(out.map((c) => c.change)).toEqual(['added', 'detected']);
    });

    // Changing which files count as agent files changes what a scan can
    // read, so the version moves with it: add the new hash below, and what
    // the version began to read to AGENT_CLASS_INTRODUCED.
    it('moves the scanner version whenever the agent file patterns change', () => {
        const HASH_AT_VERSION: Record<number, string> = {
            2: '4ea86bb44461ccd4',
            3: 'd38f77e61ccf3892',
        };
        expect(agentPatternHash()).toBe(HASH_AT_VERSION[AGENT_SCANNER_VERSION]);
        expect(
            AGENT_CLASS_INTRODUCED.some(
                (r) => r.version === AGENT_SCANNER_VERSION,
            ),
        ).toBe(true);
    });
});

describe('first sights from an earlier scan that did not read the class', () => {
    const instruction = (i: number): AgentEntry => ({
        kind: 'instructions',
        path: `d${i}/AGENTS.md`,
        digest: 'x',
    });
    const before = Array.from({ length: 20 }, (_, i) => instruction(i));
    const after = Array.from({ length: 189 }, (_, i) => instruction(i));

    it('does not call 169 instruction files added when the earlier scan was version 1 and incomplete', () => {
        const out = agentChanges(before, after, true, { earlierVersion: 1 });
        expect(out.filter((c) => c.change === 'added')).toHaveLength(0);
        expect(out.filter((c) => c.change === 'detected')).toHaveLength(169);
    });

    it('does not call skills outside dot directories added in that case', () => {
        const skills: AgentEntry[] = [0, 1, 2].map((i) => ({
            kind: 'skill',
            path: `skills/s${i}/SKILL.md`,
            name: `s${i}`,
            digest: 'x',
        }));
        const out = agentChanges([], skills, true, { earlierVersion: 1 });
        expect(out.map((c) => c.change)).toEqual([
            'detected',
            'detected',
            'detected',
        ]);
    });

    const full = {
        earlierVersion: 2,
        earlierCoverage: { instructions: { found: 189, read: 189 } },
    };

    it('still counts a real addition when the earlier scan read the class in full', () => {
        const out = agentChanges(
            after,
            [...after, instruction(500)],
            false,
            full,
        );
        expect(out).toEqual([expect.objectContaining({ change: 'added' })]);
    });

    it('calls it detected when the earlier coverage is missing, partial or the list was cut', () => {
        const next = [...after, instruction(500)];
        const change = (ctx: Parameters<typeof agentChanges>[3]) =>
            agentChanges(after, next, false, ctx)[0].change;
        expect(change({ earlierVersion: 2 })).toBe('detected');
        expect(
            change({
                earlierVersion: 2,
                earlierCoverage: { instructions: { found: 300, read: 189 } },
            }),
        ).toBe('detected');
        expect(change({ ...full, earlierIncomplete: true })).toBe('detected');
    });
});
