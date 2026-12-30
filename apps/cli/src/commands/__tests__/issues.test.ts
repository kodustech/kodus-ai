import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/issues.service.js', () => ({
    FIX_PROMPT_MAX_ISSUES: 25,
    issuesService: {
        list: vi.fn(),
        fixPrompt: vi.fn(),
        fixPromptEnabled: vi.fn(),
        checks: vi.fn(),
    },
}));

import { issuesService } from '../../services/issues.service.js';
import {
    issuesChecksAction,
    issuesListAction,
    issuesShowAction,
    plain,
} from '../issues.js';

const service = vi.mocked(issuesService);

const issue = (uuid: string): any => ({
    uuid,
    title: `Issue ${uuid}`,
    severity: 'high',
    status: 'open',
    filePath: 'src/a.ts',
    createdAt: '2026-11-01',
    repository: { id: 'r1', name: 'shop' },
});

describe('issues command actions', () => {
    let stdout: string;

    beforeEach(() => {
        vi.clearAllMocks();
        stdout = '';
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            stdout += String(chunk);
            return true;
        });
        vi.spyOn(console, 'log').mockImplementation(() => {});
        vi.spyOn(console, 'error').mockImplementation(() => {});
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    it('prints one fix prompt for the listed issues with --prompt-only', async () => {
        service.list.mockResolvedValue([issue('a'), issue('b')]);
        service.fixPrompt.mockResolvedValue({
            prompt: 'Fix these 2 issues',
            included: ['a', 'b'],
            skipped: [],
        });

        await issuesListAction({ security: true, promptOnly: true });

        expect(service.list).toHaveBeenCalledWith({
            status: undefined,
            security: true,
            repo: undefined,
        });
        expect(service.fixPrompt).toHaveBeenCalledWith(['a', 'b']);
        expect(stdout).toBe('Fix these 2 issues\n');
    });

    it('keeps --json with --prompt-only on list, as show does', async () => {
        service.list.mockResolvedValue([issue('a')]);
        const result = {
            prompt: 'Fix this issue',
            included: ['a'],
            skipped: [],
        };
        service.fixPrompt.mockResolvedValue(result);
        const logged: string[] = [];
        vi.mocked(console.log).mockImplementation((line) => {
            logged.push(String(line));
        });

        await issuesListAction({ promptOnly: true, json: true });

        // The JSON payload, not the bare prompt text.
        expect(stdout).toBe('');
        expect(logged.map((l) => JSON.parse(l))).toContainEqual(result);
    });

    it('keeps stdout empty and fails a prompt-only list with no matches', async () => {
        service.list.mockResolvedValue([]);
        await expect(
            issuesListAction({ promptOnly: true }),
        ).rejects.toMatchObject({ exitCode: 1 });
        expect(stdout).toBe('');
        expect(console.error).toHaveBeenCalled();
        expect(service.fixPrompt).not.toHaveBeenCalled();
    });

    it.each([
        ['no finished scan', [], /No finished deep scan/],
        [
            'a scan that read only a part',
            [{ issues: [], partial: true }],
            /did not read everything/,
        ],
        [
            'a whole scan with nothing found',
            [{ issues: [] }],
            /no check of the latest deep scan found a problem/,
        ],
    ])('says why there is no checks prompt: %s', async (_, repos, reason) => {
        service.checks.mockResolvedValue(repos);
        await expect(
            issuesChecksAction({ promptOnly: true }),
        ).rejects.toMatchObject({ exitCode: 1 });
        expect(stdout).toBe('');
        const printed = vi
            .mocked(console.error)
            .mock.calls.map((c) => c.join(' '))
            .join('\n');
        expect(printed).toMatch(reason);
    });

    it('prints the prompt of the given ids with show', async () => {
        service.fixPrompt.mockResolvedValue({
            prompt: 'Fix this issue',
            included: ['a'],
            skipped: [],
        });

        await issuesShowAction(['a'], { promptOnly: true });

        expect(service.fixPrompt).toHaveBeenCalledWith(['a']);
        expect(stdout).toBe('Fix this issue\n');
    });

    it('points at kodus issues show only where the fix prompt is enabled', async () => {
        service.list.mockResolvedValue([issue('a')]);
        const log = vi.mocked(console.log);
        const printedFor = async (enabled: boolean) => {
            log.mockClear();
            service.fixPromptEnabled.mockResolvedValue(enabled);
            await issuesListAction({});
            return log.mock.calls.map((c) => c.join(' ')).join('\n');
        };

        const outside = await printedFor(false);
        expect(outside).toContain('1 issue.');
        expect(outside).not.toContain('kodus issues show');
        // Guard, as before the fix: inside the alpha the hint stays.
        expect(await printedFor(true)).toContain('kodus issues show');
    });
});

describe('issues checks', () => {
    let stdout: string;
    let logged: string[];

    beforeEach(() => {
        vi.clearAllMocks();
        stdout = '';
        logged = [];
        vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
            stdout += String(chunk);
            return true;
        });
        vi.spyOn(console, 'log').mockImplementation((line) => {
            logged.push(String(line));
        });
        vi.spyOn(console, 'error').mockImplementation((line) => {
            logged.push(String(line));
        });
        vi.spyOn(console, 'warn').mockImplementation(() => {});
    });

    const repo = (fullName: string, prompt = 'Fix a security issue') => ({
        repository: { id: '1', name: 'r', fullName },
        scanId: 's1',
        partial: false,
        prompt,
        issues: [
            {
                key: 'agent:mcp-unpinned',
                title: 'MCP server not pinned to a version',
                severity: 'medium' as const,
                source: 's',
                fix: { text: 'Pin it.' },
                resources: [
                    {
                        id: '.mcp.json:3\u001b]8;;http://evil\u0007x\u202Eyy',
                        title: 't',
                    },
                ],
            },
        ],
    });

    it('prints the prompt of the one repository with --prompt-only', async () => {
        service.checks.mockResolvedValue([repo('acme/api')]);
        await issuesChecksAction({
            promptOnly: true,
            key: ['agent:mcp-unpinned'],
        });
        expect(service.checks).toHaveBeenCalledWith({
            repo: undefined,
            keys: ['agent:mcp-unpinned'],
        });
        expect(stdout).toBe('Fix a security issue\n');
    });

    it('asks for --repo when several repositories have a prompt', async () => {
        service.checks.mockResolvedValue([repo('acme/api'), repo('acme/web')]);
        // Exits non-zero, with the reason on stderr.
        await expect(
            issuesChecksAction({ promptOnly: true }),
        ).rejects.toThrow();
        expect(stdout).toBe('');
        expect(logged.join('\n')).toContain('--repo');
    });

    it('never writes a control sequence from a path to the terminal', async () => {
        service.checks.mockResolvedValue([repo('acme/api')]);
        await issuesChecksAction({});
        const out = logged.join('\n');
        expect(out).toContain('.mcp.json:3');
        expect(out).not.toContain('\u001b]8;;');
        expect(out).not.toContain('\u0007');
        expect(out).not.toContain('\u202E');
    });

    it('drops escape, bidi and tag characters', () => {
        expect(plain('a\u001b[31mb\u200Bc\u{E0041}d')).toBe('a[31mbcd');
    });
});

describe('plain', () => {
    it('does not leave half an emoji at the cut', () => {
        expect(plain('ab\u{1F600}', 3)).toBe('ab');
        expect(plain('ab\u{1F600}', 4)).toBe('ab\u{1F600}');
    });
});
