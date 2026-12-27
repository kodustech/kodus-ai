import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../services/api/index.js', () => ({
    api: { securityGate: { gate: vi.fn() } },
}));
vi.mock('../../services/git.service.js', () => ({
    gitService: { extractOrgRepo: vi.fn(), getHeadSha: vi.fn() },
}));
vi.mock('../../utils/team-key-auth.js', () => ({
    resolveTeamKeyAccess: vi.fn(),
}));

import { api } from '../../services/api/index.js';
import { gitService } from '../../services/git.service.js';
import { ApiError } from '../../types/errors.js';
import { CommandError } from '../../utils/command-errors.js';
import { CliExitError } from '../../utils/cli-exit.js';
import { resolveTeamKeyAccess } from '../../utils/team-key-auth.js';
import { securityGateAction } from '../security.js';

const gate = vi.mocked(api.securityGate.gate);
const git = vi.mocked(gitService);
const auth = vi.mocked(resolveTeamKeyAccess);

const base = {
    failOn: 'high',
    repository: { fullName: 'acme/api' },
    blocking: [],
    scan: {
        ageSeconds: 7200,
        commitSha: 'abc1234def',
        coverage: { read: 312, total: 312 },
    },
};

describe('kodus security gate', () => {
    let out: string;
    beforeEach(() => {
        vi.clearAllMocks();
        out = '';
        vi.spyOn(process.stdout, 'write').mockImplementation((c) => {
            out += String(c);
            return true;
        });
        vi.spyOn(console, 'error').mockImplementation(() => {});
        auth.mockResolvedValue({ teamKey: 'kodus_k' });
        git.extractOrgRepo.mockResolvedValue({ org: 'acme', repo: 'api' });
    });

    const run = async (options = {}) => {
        try {
            await securityGateAction({ repo: 'acme/api', ...options });
            return 0;
        } catch (e) {
            if (e instanceof CliExitError) return e.exitCode;
            throw e;
        }
    };

    it('exits 0 on a clean pass and says what was read', async () => {
        gate.mockResolvedValue({ ...base, result: 'pass', reason: 'clean' });
        expect(await run()).toBe(0);
        expect(out).toContain(
            'PASS acme/api: read 312 of 312 files, scanned 2 hours ago at abc1234. Code only.',
        );
    });

    it('exits 1 on fail and lists the blocking issues', async () => {
        gate.mockResolvedValue({
            ...base,
            result: 'fail',
            reason: 'verified-findings',
            blocking: [
                {
                    title: 'SQL in search',
                    severity: 'high',
                    filePath: 'a.ts',
                    startLine: 3,
                },
            ],
        });
        expect(await run()).toBe(1);
        expect(out).toContain(
            'FAIL acme/api: 1 verified high or higher issues.',
        );
        expect(out).toContain('HIGH SQL in search (a.ts:3)');
        expect(out).toContain(
            'Exit codes: 0 pass, 1 fail, 2 could not decide.',
        );
    });

    it('says what each blocking issue needs, the files it touches and its owner, and nothing for an older server', async () => {
        gate.mockResolvedValue({
            ...base,
            result: 'fail',
            reason: 'verified-findings',
            blocking: [
                {
                    title: 'SQL in search',
                    severity: 'high',
                    filePath: 'a.ts',
                    startLine: 3,
                    needs: 'Needs: an authenticated user of the tenant',
                    touches: 2,
                    owner: 'billing',
                },
                { title: 'Old', severity: 'high' },
            ],
        });
        expect(await run()).toBe(1);
        expect(out).toContain(
            '  HIGH SQL in search (a.ts:3)\n    Needs: an authenticated user of the tenant\n    Touches 2 files · Owner: billing',
        );
        expect(out).not.toMatch(/HIGH Old[^\n]*\n    /);
    });

    it('prints each blocking issue precondition once, and the old lines when it is absent', async () => {
        gate.mockResolvedValue({
            ...base,
            result: 'fail',
            reason: 'verified-findings',
            blocking: [
                {
                    title: 'SQL in search',
                    severity: 'high',
                    filePath: 'a.ts',
                    startLine: 3,
                    needs: 'Needs: the metrics port is reachable',
                    precondition: 'the metrics port is reachable',
                },
                {
                    title: 'Path walk',
                    severity: 'high',
                    needs: 'Entry: upload handler (b.ts:9)',
                    precondition: 'a logged-in user',
                },
                { title: 'Old', severity: 'high', needs: 'Needs: a token' },
            ],
        });
        expect(await run()).toBe(1);
        expect(out).toContain(
            '  HIGH SQL in search (a.ts:3)\n    needs: the metrics port is reachable\n',
        );
        expect(out).not.toContain('Needs: the metrics port');
        expect(out).toContain(
            '  HIGH Path walk\n    Entry: upload handler (b.ts:9)\n    needs: a logged-in user',
        );
        expect(out).toContain('  HIGH Old\n    Needs: a token\n');
        expect(out).not.toMatch(/HIGH Old[^\n]*\n[^\n]*\n    needs:/);
    });

    it('exits 2 on unknown, with the reason in words', async () => {
        gate.mockResolvedValue({
            ...base,
            result: 'unknown',
            reason: 'partial-scan',
            scan: {
                ...base.scan,
                partialCause: 'stopped-by-budget',
                coverage: { read: 4, total: 2027 },
            },
        });
        expect(await run()).toBe(2);
        expect(out).toContain(
            'UNKNOWN acme/api: the latest scan read 4 of 2,027 files (it stopped at the spending limit). It cannot show the repository is clear.',
        );
    });

    it('exits 2 on a reason or result it does not know, never 0', async () => {
        gate.mockResolvedValue({
            ...base,
            result: 'pass',
            reason: 'new-reason',
        });
        expect(await run()).toBe(2);
        gate.mockResolvedValue({
            ...base,
            result: 'maybe',
            reason: 'x',
        } as any);
        expect(await run()).toBe(2);
        gate.mockResolvedValue({ nonsense: true } as any);
        expect(await run()).toBe(2);
    });

    it.each([401, 403, 404, 429, 500])('exits 2 on HTTP %i', async (status) => {
        gate.mockRejectedValue(new ApiError(status, 'nope'));
        expect(await run()).toBe(2);
        expect(out).toContain('COULD NOT DECIDE: nope.');
    });

    it('exits 2 on a network error', async () => {
        gate.mockRejectedValue(new TypeError('fetch failed'));
        expect(await run()).toBe(2);
        expect(out).toContain('COULD NOT DECIDE');
    });

    it('exits 2 and prints the auth message with no key', async () => {
        auth.mockRejectedValue(
            new CommandError(
                'AUTH_REQUIRED',
                'No team key. Set KODUS_TEAM_KEY.',
            ),
        );
        expect(await run()).toBe(2);
        expect(out).toContain(
            'COULD NOT DECIDE: No team key. Set KODUS_TEAM_KEY.',
        );
        expect(gate).not.toHaveBeenCalled();
    });

    it('prints raw JSON with the exit code', async () => {
        gate.mockResolvedValue({
            ...base,
            result: 'fail',
            reason: 'verified-findings',
        });
        expect(await run({ json: true })).toBe(1);
        const parsed = JSON.parse(out);
        expect(parsed).toMatchObject({ result: 'fail', exitCode: 1 });
    });

    it('resolves --commit HEAD with git and sends the params', async () => {
        git.getHeadSha.mockResolvedValue('0123456789abcdef');
        gate.mockResolvedValue({ ...base, result: 'pass', reason: 'clean' });
        await run({ commit: 'HEAD', maxAge: '24h', failOn: 'medium' });
        expect(gate).toHaveBeenCalledWith('kodus_k', {
            repository: 'acme/api',
            failOn: 'medium',
            commit: '0123456789abcdef',
            maxAge: '24h',
        });
    });

    it('exits 2 when HEAD cannot be resolved or --fail-on is wrong', async () => {
        git.getHeadSha.mockResolvedValue(null);
        expect(await run({ commit: 'HEAD' })).toBe(2);
        expect(await run({ failOn: 'urgent' })).toBe(2);
        expect(gate).not.toHaveBeenCalled();
    });

    it.each(['repo', 'commit', 'maxAge'])(
        'exits 2 when --%s is passed blank, as an unset variable leaves it',
        async (option) => {
            gate.mockResolvedValue({
                ...base,
                result: 'pass',
                reason: 'clean',
            });
            expect(await run({ [option]: ' ' })).toBe(2);
            expect(out).toContain('was passed with no value');
            expect(gate).not.toHaveBeenCalled();
        },
    );

    it('defaults the repository to the origin remote', async () => {
        gate.mockResolvedValue({ ...base, result: 'pass', reason: 'clean' });
        await securityGateAction({});
        expect(gate.mock.calls[0][1].repository).toBe('acme/api');
    });

    it('says the scan is of another commit or too old', async () => {
        gate.mockResolvedValue({
            ...base,
            result: 'unknown',
            reason: 'stale-scan',
            scan: { ...base.scan, staleness: { commitMatches: false } },
        });
        await run({ commit: 'def5678abc' });
        expect(out).toContain('the latest scan is of abc1234, not def5678.');
        out = '';
        gate.mockResolvedValue({
            ...base,
            result: 'unknown',
            reason: 'stale-scan',
            scan: {
                ...base.scan,
                ageSeconds: 3 * 86400,
                staleness: { olderThanMaxAge: true },
            },
        });
        await run({ maxAge: '24h' });
        expect(out).toContain('the latest scan is 3 days old, older than 24h.');
    });
});
