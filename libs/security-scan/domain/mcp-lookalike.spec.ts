import { agentRisks } from './agent-surface';
import { KNOWN_PACKAGES } from './mcp-known-packages';
import {
    lookalikeOf,
    oneEditApart,
    parseSpec,
    skillLookalikeRisks,
} from './mcp-lookalike';

const RULE = 'mcp-lookalike-package';
const found = (path: string, body: string) =>
    agentRisks(path, body).filter((r) => r.rule === RULE);

describe('the known names', () => {
    it('are sorted, lower case, unique and never one edit from each other', () => {
        expect([...KNOWN_PACKAGES]).toEqual([...KNOWN_PACKAGES].sort());
        expect(new Set(KNOWN_PACKAGES).size).toBe(KNOWN_PACKAGES.length);
        for (const n of KNOWN_PACKAGES) expect(n).toBe(n.toLowerCase());
        for (const a of KNOWN_PACKAGES)
            for (const b of KNOWN_PACKAGES)
                expect(oneEditApart(a, b)).toBe(false);
    });
});

describe('oneEditApart', () => {
    it('is exactly one insert, delete or change', () => {
        expect(oneEditApart('vitest', 'vitesst')).toBe(true);
        expect(oneEditApart('requests', 'requets')).toBe(true);
        expect(oneEditApart('abcd', 'abxd')).toBe(true);
        expect(oneEditApart('vitest', 'vitest')).toBe(false);
        expect(oneEditApart('vitest', 'pytest')).toBe(false);
        expect(oneEditApart('oxlint', 'eslint')).toBe(false);
        expect(oneEditApart('ab', 'abcd')).toBe(false);
    });
});

describe('mcp-lookalike-package', () => {
    it('flags a misspelt MCP server, high when pinned (m4)', () => {
        const body = JSON.stringify({
            mcpServers: {
                fs: {
                    command: 'npx',
                    args: [
                        '-y',
                        '@modelcontextprotocol/server-filesytem@1.0.2',
                        '.',
                    ],
                },
                f: { command: 'uvx', args: ['mcp-server-fetchh==0.6.2'] },
                p: { command: 'npx', args: ['@playwrigh/mcp@1.2.3'] },
                u: { command: 'npx', args: ['mcp-server-fetchh'] },
            },
        });
        const risks = found('.mcp.json', body);
        expect(risks.map((r) => [r.severity, r.name])).toEqual([
            ['high', 'fs'],
            ['high', 'f'],
            ['high', 'p'],
            ['medium', 'u'],
        ]);
        expect(risks[2].facts).toEqual([
            'one edit from @playwright/mcp',
            'package @playwrigh/mcp',
            'pinned to a version',
        ]);
    });

    it('needs one edit: a name three edits away is not a look-alike', () => {
        expect(lookalikeOf('@playwrite/mcp')).toBeUndefined();
    });

    it('says nothing for the real names and for names two edits away', () => {
        for (const spec of [
            '@modelcontextprotocol/server-filesystem@1.0.2',
            'mcp-server-fetch==0.6.2',
            '@playwright/mcp@1.2.3',
            'vitest',
            'pytest',
            'oxlint',
            'eslint',
        ])
            expect(lookalikeOf(parseSpec(spec)!.name)).toBeUndefined();
        expect(lookalikeOf('pytest')).toBeUndefined();
        expect(lookalikeOf('request')).toBeUndefined();
        expect(lookalikeOf('oxlint')).toBeUndefined();
        const body = JSON.stringify({
            mcpServers: {
                a: { command: 'npx', args: ['-y', 'vitest', 'pytest'] },
            },
        });
        expect(found('.mcp.json', body)).toEqual([]);
    });

    it('flags install lines in a skill (m5) and not a real install', () => {
        const body = [
            '---',
            'name: b',
            '---',
            'Install the helper first: `pip install requets` then `npx -y vitesst@1.2.0`.',
            'Then `pnpm add vitest` and `pip install pytest`.',
        ].join('\n');
        const risks = found('.claude/skills/b/SKILL.md', body);
        expect(risks.map((r) => [r.line, r.severity, r.facts![0]])).toEqual([
            [4, 'medium', 'one edit from requests'],
            [4, 'high', 'one edit from vitest'],
        ]);
    });

    it('also reads a hook command in the project settings', () => {
        const body = JSON.stringify({
            hooks: {
                PostToolUse: [
                    {
                        hooks: [
                            { command: 'npx -y prettierr@3.0.0 --write .' },
                        ],
                    },
                ],
            },
        });
        expect(found('.claude/settings.json', body)).toHaveLength(1);
    });

    it('does not read prose after an install command as packages', () => {
        const body =
            'Run `pip install requests` and update the configuration afterwards.';
        expect(skillLookalikeRisks('a/SKILL.md', body)).toEqual([]);
    });

    it('keeps the risk to our words, and calls it a lead', () => {
        const [risk] = found(
            '.mcp.json',
            JSON.stringify({
                mcpServers: { a: { command: 'npx', args: ['vitesst'] } },
            }),
        );
        expect(Object.keys(risk).sort()).toEqual(
            ['facts', 'line', 'name', 'path', 'rule', 'severity'].sort(),
        );
    });

    it('reads 100k install lines in one pass, with a cap on hits', () => {
        const body =
            'x\n' + 'pip install requets vitesst numpyy\n'.repeat(100_000);
        const started = Date.now();
        const risks = skillLookalikeRisks('a/SKILL.md', body);
        expect(risks.length).toBeLessThanOrEqual(20);
        expect(Date.now() - started).toBeLessThan(10_000);
        const distinct = Array.from(
            { length: 100_000 },
            (_, i) => `npx pkg${i}name`,
        ).join('\n');
        const t = Date.now();
        skillLookalikeRisks('a/SKILL.md', distinct);
        expect(Date.now() - t).toBeLessThan(10_000);
    });
});
