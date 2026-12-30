import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs/promises';
import path from 'path';
import os from 'os';
import { spawn } from 'child_process';
import { KODUS_MARKER, generateHookScript } from '../hook/install.js';

// Mock gitService
vi.mock('../../services/git.service.js', () => ({
    gitService: {
        isGitRepository: vi.fn().mockResolvedValue(true),
        getGitRoot: vi.fn(),
        getHooksDir: vi.fn(),
    },
}));

// Mock @inquirer/prompts
vi.mock('@inquirer/prompts', () => ({
    confirm: vi.fn(),
}));

import { gitService } from '../../services/git.service.js';
import { confirm } from '@inquirer/prompts';
import { installAction } from '../hook/install.js';
import { uninstallAction } from '../hook/uninstall.js';
import { statusAction } from '../hook/status.js';

const mockConfirm = vi.mocked(confirm);

let tmpDir: string;

beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kodus-hook-test-'));
    const hooksDir = path.join(tmpDir, '.git', 'hooks');
    await fs.mkdir(hooksDir, { recursive: true });

    vi.mocked(gitService.isGitRepository).mockResolvedValue(true);
    vi.mocked(gitService.getGitRoot).mockResolvedValue(tmpDir);
    vi.mocked(gitService.getHooksDir).mockResolvedValue(hooksDir);
});

afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
    vi.restoreAllMocks();
});

function hookPath(): string {
    return path.join(tmpDir, '.git', 'hooks', 'pre-push');
}

describe('hook install', () => {
    it('creates hook at the correct path', async () => {
        await installAction({ failOn: 'critical', fast: true });
        const content = await fs.readFile(hookPath(), 'utf-8');
        expect(content).toBeTruthy();
    });

    it('hook contains marker and is executable', async () => {
        await installAction({ failOn: 'critical', fast: true });
        const content = await fs.readFile(hookPath(), 'utf-8');
        expect(content).toContain(KODUS_MARKER);

        const stat = await fs.stat(hookPath());
        // Check executable bit (owner)
        expect(stat.mode & 0o100).toBeTruthy();
    });

    it('respects --fail-on severity option', async () => {
        await installAction({ failOn: 'warning', fast: true });
        const content = await fs.readFile(hookPath(), 'utf-8');
        expect(content).toContain('--fail-on warning');
    });

    it('does not overwrite existing non-kodus hook without --force', async () => {
        // Write a third-party hook
        await fs.writeFile(hookPath(), '#!/bin/sh\necho "third-party hook"\n');

        mockConfirm.mockResolvedValue(false);

        await installAction({});

        const content = await fs.readFile(hookPath(), 'utf-8');
        expect(content).toContain('third-party hook');
        expect(content).not.toContain(KODUS_MARKER);
    });

    it('overwrites existing kodus hook without prompting', async () => {
        // Write an old kodus hook
        await fs.writeFile(
            hookPath(),
            `#!/bin/sh\n${KODUS_MARKER}\nkodus review --fail-on error\n`,
        );

        await installAction({ failOn: 'critical', fast: true });

        const content = await fs.readFile(hookPath(), 'utf-8');
        expect(content).toContain('--fail-on critical');
    });
});

/** Runs the installed hook as git would, on branch `feature`, with a fake `kodus` that records its arguments and exits with `reviewExit`. */
async function pushWithHook(
    stdin: string,
    reviewExit: number,
): Promise<{ exitCode: number | null; reviews: string[] }> {
    const bin = path.join(tmpDir, 'bin');
    const calls = path.join(tmpDir, 'calls');
    await fs.mkdir(bin, { recursive: true });
    await fs.writeFile(
        path.join(bin, 'kodus'),
        `#!/bin/sh\necho "$*" >> "${calls}"\nexit ${reviewExit}\n`,
        { mode: 0o755 },
    );
    await fs.writeFile(path.join(bin, 'git'), '#!/bin/sh\necho feature\n', {
        mode: 0o755,
    });
    await fs.writeFile(hookPath(), generateHookScript('critical', true), {
        mode: 0o755,
    });

    const exitCode = await new Promise<number | null>((resolve, reject) => {
        const child = spawn('sh', [hookPath(), 'origin'], {
            env: { PATH: `${bin}:${process.env.PATH}` },
            stdio: ['pipe', 'ignore', 'ignore'],
        });
        child.on('error', reject);
        child.on('close', resolve);
        child.stdin.end(stdin);
    });
    const reviews = (await fs.readFile(calls, 'utf-8').catch(() => ''))
        .split('\n')
        .filter(Boolean);
    return { exitCode, reviews };
}

describe.each([
    ['SHA-1', 40],
    ['SHA-256', 64],
])('the installed hook in a %s repository', (_format, length) => {
    const zero = '0'.repeat(length);
    const local = '1'.repeat(length);
    const remote = '2'.repeat(length);

    it('lets the first push of a branch through without a review', async () => {
        const push = await pushWithHook(
            `refs/heads/feature ${local} refs/heads/feature ${zero}\n`,
            1,
        );
        expect(push).toEqual({ exitCode: 0, reviews: [] });
    });

    it('lets a branch deletion through without a review', async () => {
        const push = await pushWithHook(
            `(delete) ${zero} refs/heads/feature ${remote}\n`,
            1,
        );
        expect(push).toEqual({ exitCode: 0, reviews: [] });
    });

    it('reviews a later push and blocks it when the review fails', async () => {
        const push = await pushWithHook(
            `refs/heads/feature ${local} refs/heads/feature ${remote}\n`,
            1,
        );
        expect(push.exitCode).toBe(1);
        expect(push.reviews).toEqual([
            expect.stringContaining('review --branch origin/feature'),
        ]);
    });
});

describe('hook uninstall', () => {
    it('removes hook with kodus marker', async () => {
        await fs.writeFile(
            hookPath(),
            `#!/bin/sh\n${KODUS_MARKER}\nkodus review\n`,
        );

        await uninstallAction();

        await expect(fs.access(hookPath())).rejects.toThrow();
    });

    it('does not remove third-party hook', async () => {
        await fs.writeFile(hookPath(), '#!/bin/sh\necho "third-party"\n');

        await uninstallAction();

        const content = await fs.readFile(hookPath(), 'utf-8');
        expect(content).toContain('third-party');
    });

    it('removes only the review hook and preserves the Trace pre-push block', async () => {
        await fs.writeFile(
            hookPath(),
            [
                '#!/bin/sh',
                KODUS_MARKER,
                'kodus review --fail-on error',
                '',
                '# kodus-trace',
                'kodus trace distill --branch feature --head abc',
                '# /kodus-trace',
                '',
            ].join('\n'),
        );

        await uninstallAction();

        const content = await fs.readFile(hookPath(), 'utf-8');
        expect(content).not.toContain(KODUS_MARKER);
        expect(content).not.toContain('kodus review');
        expect(content).toContain('# kodus-trace');
        expect(content).toContain('kodus trace distill');
    });
});

describe('hook status', () => {
    it('detects installed kodus hook', async () => {
        const script = generateHookScript('critical', true);
        await fs.writeFile(hookPath(), script);

        const consoleSpy = vi.spyOn(console, 'log');
        await statusAction();

        const output = consoleSpy.mock.calls.map((c) => c.join(' ')).join('\n');
        expect(output).toContain('installed');
        expect(output).toContain('critical');
    });

    it('detects when no hook is installed', async () => {
        const consoleSpy = vi.spyOn(console, 'log');
        await statusAction();

        const output = consoleSpy.mock.calls.map((c) => c.join(' ')).join('\n');
        expect(output).toContain('not installed');
    });

    const statusOutput = async () => {
        const consoleSpy = vi.spyOn(console, 'log');
        await statusAction();
        return consoleSpy.mock.calls.map((c) => c.join(' ')).join('\n');
    };

    it.each([
        ['on its own', ''],
        [
            'with a Trace block',
            '\n# kodus-trace\nkodus trace distill\n# /kodus-trace\n',
        ],
    ])('does not call a current script outdated %s', async (_label, trace) => {
        await fs.writeFile(
            hookPath(),
            `${generateHookScript('error', false)}${trace}`,
        );

        expect(await statusOutput()).not.toContain('outdated');
    });

    it('says a script from another version is outdated, and how to refresh it with the same settings', async () => {
        await fs.writeFile(
            hookPath(),
            generateHookScript('error', false).replace(
                "''|*[!0]*) ;;",
                '0000000000000000000000000000000000000000) continue ;;',
            ),
        );

        const output = await statusOutput();
        expect(output).toContain('outdated');
        expect(output).toContain(
            'kodus hook install --fail-on error --no-fast',
        );
    });

    it('refreshes an outdated script with its settings and keeps the Trace block', async () => {
        await fs.writeFile(
            hookPath(),
            '#!/bin/sh\n# kodus-hook\nkodus review --fail-on error\n\n# kodus-trace\nkodus trace distill\n# /kodus-trace\n',
        );
        await installAction({ failOn: 'error', fast: false });

        expect(await statusOutput()).not.toContain('outdated');
        expect(await fs.readFile(hookPath(), 'utf-8')).toContain(
            'kodus trace distill',
        );
    });
});
