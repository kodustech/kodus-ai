import {
    BadRequestException,
    ForbiddenException,
    HttpException,
    NotFoundException,
    UnauthorizedException,
} from '@nestjs/common';

import { ReleaseGateUseCase } from '@libs/security-scan/application/release-gate.use-case';
import { GetSecurityScansUseCase } from '@libs/security-scan/application/get-security-scans.use-case';

import { CliSecurityGateController } from '../cli/cli-security-gate.controller';

const ORG = 'org-1';
const repo = (id: string, full: string) => ({
    id,
    name: full.split('/')[1],
    full_name: full,
    http_url: `https://github.com/${full}.git`,
});

function setup(opts: {
    capabilities?: string[];
    repositoryIds?: string[];
    alpha?: boolean;
    scans?: object[];
    issues?: object[];
    /** Counters the limiter has seen, by key; calls past `limit` are refused. */
    limit?: number;
}) {
    const configs = {
        findByOrganizationAndConfigKey: jest.fn(async (org: string) =>
            org === ORG
                ? [
                      {
                          integration: { platform: 'GITHUB' },
                          configValue: [
                              repo('r1', 'acme/api'),
                              repo('r2', 'acme/web'),
                          ],
                      },
                      {
                          integration: { platform: 'GITLAB' },
                          configValue: [
                              {
                                  ...repo('g1', 'acme/api'),
                                  http_url: 'https://gitlab.com/acme/api.git',
                              },
                          ],
                      },
                  ]
                : [],
        ),
    };
    // Answers as the repository does: this repository's latest finished
    // scan that read code, wherever it sits among the others.
    const latestCode = (key: { id: string }) =>
        ((opts.scans ?? []) as any[]).find(
            (s) =>
                s.repository.id === key.id &&
                (s.status === 'completed' ||
                    s.status === 'stopped_by_budget') &&
                (!s.analyses || s.analyses.includes('code')),
        ) ?? null;
    const scans = {
        // The old use case looked through this window only.
        findRecent: jest.fn(async (_o: string, _k: unknown, limit: number) =>
            (opts.scans ?? []).slice(0, limit),
        ),
        findLatestCodeScan: jest.fn(async (_org: string, key: any) =>
            latestCode(key),
        ),
        findLatestContextEvidence: jest.fn(async () => ({
            uuid: 'r1',
            readGaps: [],
            liveKeys: 0,
            agentHigh: 0,
            failedAccounts: 0,
            packagesRead: true,
        })),
    };
    const issues = {
        findOpenScanFindingVerdicts: jest.fn(async () => opts.issues ?? []),
    };
    const getScans = new GetSecurityScansUseCase(
        scans as never,
        configs as never,
    );
    const schedules = { find: jest.fn(async () => null) };
    const useCase = new ReleaseGateUseCase(
        scans as never,
        issues as never,
        getScans,
        schedules as never,
    );
    const counts = new Map<string, number>();
    const rateLimiter = {
        checkRateLimit: jest.fn(async (id: string) => {
            const n = (counts.get(id) ?? 0) + 1;
            counts.set(id, n);
            const max = opts.limit ?? 1000;
            return {
                allowed: n <= max,
                remaining: Math.max(0, max - n),
                resetAt: new Date('2026-12-20T13:00:00.000Z'),
            };
        }),
    };
    const keys = {
        validateKey: jest.fn(async (key: string) =>
            key === 'kodus_good'
                ? {
                      keyId: 'k1',
                      keyName: 'ci',
                      team: { uuid: 't1' },
                      organization: { uuid: ORG },
                      config: {
                          capabilities: opts.capabilities ?? [
                              'securityGate:read',
                          ],
                          ...(opts.repositoryIds
                              ? { repositoryIds: opts.repositoryIds }
                              : {}),
                      },
                  }
                : null,
        ),
    };
    const alpha = { isEnabledFor: jest.fn(async () => opts.alpha ?? true) };
    const controller = new CliSecurityGateController(
        keys as never,
        useCase,
        alpha as never,
        rateLimiter as never,
    );
    return { controller, issues, scans, rateLimiter, schedules };
}

const scanOf = (id: string, over: object = {}) => ({
    uuid: 'scan-' + id,
    status: 'completed',
    analyses: ['code'],
    finishedAt: '2026-12-18T10:00:00.000Z',
    commitSha: 'abc123',
    repository: {
        id,
        name: 'api',
        fullName: 'acme/api',
        platform: 'GITHUB',
        host: 'github.com',
    },
    coverage: { unitsFailed: 0, unitsSkippedByBudget: 0, notExaminedTotal: 0 },
    ...over,
});

describe('CliSecurityGateController', () => {
    it('refuses a missing or invalid key', async () => {
        const { controller } = setup({ repositoryIds: ['r1'] });
        await expect(
            controller.gate(undefined, undefined, 'r1'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
        await expect(
            controller.gate('kodus_bad', undefined, 'r1'),
        ).rejects.toBeInstanceOf(UnauthorizedException);
    });

    it('refuses a key without the securityGate:read capability', async () => {
        const { controller, issues, rateLimiter } = setup({
            capabilities: ['runs:read'],
            repositoryIds: ['r1'],
        });
        await expect(
            controller.gate('kodus_good', undefined, 'r1'),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(issues.findOpenScanFindingVerdicts).not.toHaveBeenCalled();
        // It does not use up the requests of the team's own gate either.
        expect(rateLimiter.checkRateLimit).not.toHaveBeenCalled();
    });

    it('refuses an organization without the deep scan alpha', async () => {
        const { controller, issues } = setup({
            repositoryIds: ['r1'],
            alpha: false,
        });
        await expect(
            controller.gate('kodus_good', undefined, 'r1'),
        ).rejects.toBeInstanceOf(ForbiddenException);
        expect(issues.findOpenScanFindingVerdicts).not.toHaveBeenCalled();
    });

    it('asks for the id when two repositories the key reaches share a name', async () => {
        const both = setup({ repositoryIds: ['r1', 'g1'] });
        await expect(
            both.controller.gate('kodus_good', undefined, 'acme/api'),
        ).rejects.toThrow(/use the repository id/);
        await both.controller.gate('kodus_good', undefined, 'g1');
        expect(both.scans.findLatestCodeScan).toHaveBeenCalledWith(ORG, {
            id: 'g1',
            platform: 'GITLAB',
            host: 'gitlab.com',
        });
        // A key that reaches only one of them is not ambiguous.
        const one = setup({ repositoryIds: ['g1'] });
        await one.controller.gate('kodus_good', undefined, 'acme/api');
        expect(one.scans.findLatestCodeScan).toHaveBeenCalledWith(ORG, {
            id: 'g1',
            platform: 'GITLAB',
            host: 'gitlab.com',
        });
    });

    it('answers not found for a repository outside the key list, or with no list', async () => {
        const outside = setup({ repositoryIds: ['r1'] });
        await expect(
            outside.controller.gate('kodus_good', undefined, 'acme/web'),
        ).rejects.toBeInstanceOf(NotFoundException);
        await expect(
            outside.controller.gate('kodus_good', undefined, 'r2'),
        ).rejects.toBeInstanceOf(NotFoundException);
        const none = setup({});
        await expect(
            none.controller.gate('kodus_good', undefined, 'r1'),
        ).rejects.toBeInstanceOf(NotFoundException);
        // An id the org does not hold reads the same as one outside the list.
        const unknown = setup({ repositoryIds: ['r9'] });
        await expect(
            unknown.controller.gate('kodus_good', undefined, 'r9'),
        ).rejects.toBeInstanceOf(NotFoundException);
        expect(
            outside.issues.findOpenScanFindingVerdicts,
        ).not.toHaveBeenCalled();
    });

    it('fails on a verified issue and ignores one the check could not judge', async () => {
        const { controller, issues } = setup({
            repositoryIds: ['r1'],
            scans: [scanOf('r1')],
            issues: [
                { uuid: 'i1', title: 'SQLi', severity: 'high', verified: true },
                {
                    uuid: 'i2',
                    title: 'XSS',
                    severity: 'critical',
                    verified: false,
                },
                { uuid: 'i3', title: 'SSRF', severity: 'critical' },
            ],
        });
        const answer = await controller.gate(
            'kodus_good',
            undefined,
            'acme/api',
        );
        expect(answer).toMatchObject({
            result: 'fail',
            repository: { id: 'r1', fullName: 'acme/api' },
            scan: { id: 'scan-r1', commitSha: 'abc123', partial: false },
            counts: { notVerified: 2 },
        });
        expect(answer.blocking.map((b) => b.uuid)).toEqual(['i1']);
        expect(issues.findOpenScanFindingVerdicts).toHaveBeenCalledWith({
            organizationId: ORG,
            repositoryPlatform: 'GITHUB',
            repositoryHost: 'github.com',
            repositoryId: 'r1',
        });
    });

    it('is unknown when the repository was never scanned or the scan stopped by budget', async () => {
        const never = setup({ repositoryIds: ['r1'] });
        expect(
            await never.controller.gate('kodus_good', undefined, 'acme/api'),
        ).toMatchObject({ result: 'unknown', reason: 'never-scanned' });

        const budget = setup({
            repositoryIds: ['r1'],
            scans: [scanOf('r1', { status: 'stopped_by_budget' })],
        });
        expect(
            await budget.controller.gate(
                'kodus_good',
                'Bearer kodus_good',
                'r1',
            ),
        ).toMatchObject({ result: 'unknown', reason: 'partial-scan' });

        // A newer scan without code says nothing about code findings.
        const infraOnly = setup({
            repositoryIds: ['r1'],
            scans: [
                scanOf('r1', { uuid: 'infra', analyses: ['infrastructure'] }),
                scanOf('r1'),
            ],
        });
        expect(
            await infraOnly.controller.gate('kodus_good', undefined, 'r1'),
        ).toMatchObject({ result: 'pass', scan: { id: 'scan-r1' } });
    });

    it('rejects an unknown failOn', async () => {
        const { controller } = setup({ repositoryIds: ['r1'] });
        await expect(
            controller.gate('kodus_good', undefined, 'r1', 'urgent'),
        ).rejects.toThrow(
            new BadRequestException(
                'failOn must be one of critical, high, medium, low',
            ),
        );
        await expect(
            controller.gate('kodus_good', undefined, 'r1', 'urgent'),
        ).rejects.toBeInstanceOf(BadRequestException);
    });

    describe('freshness params', () => {
        it('returns the old fields when neither param is given', async () => {
            const { controller } = setup({
                repositoryIds: ['r1'],
                scans: [scanOf('r1')],
            });
            const answer = await controller.gate('kodus_good', undefined, 'r1');
            expect(answer.result).toBe('pass');
            expect(answer.scan).not.toHaveProperty('staleness');
            expect(answer.scan).toMatchObject({
                id: 'scan-r1',
                status: 'completed',
                commitSha: 'abc123',
                partial: false,
            });
        });

        it('answers stale-scan for a scan older than maxAge', async () => {
            const { controller } = setup({
                repositoryIds: ['r1'],
                scans: [
                    scanOf('r1', {
                        finishedAt: new Date(
                            Date.now() - 3 * 86400_000,
                        ).toISOString(),
                    }),
                ],
            });
            const answer = await controller.gate(
                'kodus_good',
                undefined,
                'r1',
                undefined,
                undefined,
                '24h',
            );
            expect(answer).toMatchObject({
                result: 'unknown',
                reason: 'stale-scan',
                scan: { staleness: { olderThanMaxAge: true } },
            });
        });

        it('matches a commit by prefix, either way, and refuses a different or missing one', async () => {
            const at = (commit: string, sha?: string) =>
                setup({
                    repositoryIds: ['r1'],
                    scans: [
                        scanOf('r1', {
                            commitSha: sha,
                            finishedAt: new Date().toISOString(),
                        }),
                    ],
                }).controller.gate(
                    'kodus_good',
                    undefined,
                    'r1',
                    undefined,
                    commit,
                );
            expect(await at('abc1234', 'abc1234def')).toMatchObject({
                result: 'pass',
            });
            expect(await at('ABC1234DEF0', 'abc1234def')).toMatchObject({
                result: 'pass',
            });
            expect(await at('def5678', 'abc1234def')).toMatchObject({
                reason: 'stale-scan',
                scan: { staleness: { commitMatches: false } },
            });
            expect(await at('abc1234', undefined)).toMatchObject({
                reason: 'stale-scan',
            });
            await expect(at('abc1', 'abc1234def')).rejects.toBeInstanceOf(
                BadRequestException,
            );
        });

        it('rejects a maxAge that is not a number of seconds or like 24h', async () => {
            const { controller } = setup({ repositoryIds: ['r1'] });
            for (const bad of ['soon', '30s', '91d', '-5', '1.5h', '']) {
                await expect(
                    controller.gate(
                        'kodus_good',
                        undefined,
                        'r1',
                        undefined,
                        undefined,
                        bad,
                    ),
                ).rejects.toThrow(
                    'maxAge must be a number of seconds or like 24h.',
                );
            }
        });

        it('keeps fail first and adds the staleness', async () => {
            const { controller } = setup({
                repositoryIds: ['r1'],
                scans: [
                    scanOf('r1', {
                        finishedAt: new Date(
                            Date.now() - 3 * 86400_000,
                        ).toISOString(),
                    }),
                ],
                issues: [
                    {
                        uuid: 'i1',
                        title: 'x',
                        severity: 'high',
                        verified: true,
                    },
                ],
            });
            const answer = await controller.gate(
                'kodus_good',
                undefined,
                'r1',
                undefined,
                undefined,
                '24h',
            );
            expect(answer).toMatchObject({
                result: 'fail',
                reason: 'verified-findings',
                scan: { staleness: { olderThanMaxAge: true } },
            });
        });

        it('says why a budget-stopped scan is partial and how much it read', async () => {
            const { controller } = setup({
                repositoryIds: ['r1'],
                scans: [
                    scanOf('r1', {
                        status: 'stopped_by_budget',
                        coverage: {
                            unitsTotal: 2027,
                            unitsDone: 4,
                            unitsFailed: 0,
                            unitsSkippedByBudget: 2023,
                        },
                    }),
                ],
            });
            const answer = await controller.gate('kodus_good', undefined, 'r1');
            expect(answer).toMatchObject({
                reason: 'partial-scan',
                scan: {
                    partialCause: 'stopped-by-budget',
                    coverage: { read: 4, total: 2027 },
                },
            });
        });

        it('finds the code scan under 120 newer scans of other kinds', async () => {
            const newer = Array.from({ length: 120 }, (_, i) =>
                scanOf('r1', { uuid: 'n' + i, analyses: ['infrastructure'] }),
            );
            const { controller } = setup({
                repositoryIds: ['r1'],
                scans: [...newer, scanOf('r1')],
            });
            const answer = await controller.gate('kodus_good', undefined, 'r1');
            expect(answer.reason).toBe('clean');
        });
    });

    describe('rate limit', () => {
        it('refuses the call past the limit with a 429, counted by team and before reading the findings', async () => {
            const { controller, rateLimiter, issues } = setup({
                repositoryIds: ['r1'],
                scans: [scanOf('r1')],
                limit: 2,
            });
            await controller.gate('kodus_good', undefined, 'r1');
            await controller.gate('kodus_good', undefined, 'r1');
            const reads = issues.findOpenScanFindingVerdicts.mock.calls.length;
            const err: any = await controller
                .gate('kodus_good', undefined, 'r1')
                .catch((e) => e);
            expect(err).toBeInstanceOf(HttpException);
            expect(err.getStatus()).toBe(429);
            expect(err.getResponse().details).toMatchObject({ remaining: 0 });
            expect(issues.findOpenScanFindingVerdicts.mock.calls.length).toBe(
                reads,
            );
            expect(rateLimiter.checkRateLimit).toHaveBeenCalledWith('gate:t1');
        });
    });
});
