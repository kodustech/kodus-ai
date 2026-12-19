import { ReleaseGateUseCase } from './release-gate.use-case';

const key = { id: '123', platform: 'GITHUB', host: 'github.com' };

describe('ReleaseGateUseCase', () => {
    afterEach(() => jest.useRealTimers());

    const build = (evidence: unknown) => {
        const scans = {
            findRecent: jest.fn().mockResolvedValue([]),
            findLatestContextEvidence: jest.fn().mockResolvedValue(evidence),
        };
        const issues = {
            findOpenScanFindingVerdicts: jest.fn().mockResolvedValue([]),
        };
        const getScans = {
            namedRepositories: jest
                .fn()
                .mockResolvedValue([
                    { key, name: 'app', fullName: 'acme/app' },
                ]),
        };
        return new ReleaseGateUseCase(
            scans as any,
            issues as any,
            getScans as any,
        );
    };
    const check = (uc: ReleaseGateUseCase) =>
        uc.check({
            organizationId: 'org',
            reach: ['123'],
            repository: 'acme/app',
        });

    it('returns concerns beside never-scanned and the report age', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-01-01T01:00:00Z'));
        const answer = await check(
            build({
                uuid: 'r1',
                finishedAt: '2026-01-01T00:00:00Z',
                commitSha: 'abc',
                readGaps: ['files'],
                liveKeys: 1,
                agentHigh: 0,
                failedAccounts: 0,
            }),
        );
        expect(answer.result).toBe('unknown');
        expect(answer.reason).toBe('never-scanned');
        expect(answer.concerns.map((c) => c.code)).toContain('live-aws-key');
        expect(answer.report).toMatchObject({
            scanId: 'r1',
            commitSha: 'abc',
            ageSeconds: 3600,
        });
    });

    it('computes scan.ageSeconds from finishedAt', async () => {
        jest.useFakeTimers().setSystemTime(new Date('2026-01-01T00:10:00Z'));
        const uc = build(null);
        (uc as any).scans.findRecent.mockResolvedValue([
            {
                uuid: 's1',
                status: 'completed',
                repository: key,
                finishedAt: '2026-01-01T00:00:00Z',
                coverage: {},
            },
        ]);
        const answer = await check(uc);
        expect(answer.scan?.ageSeconds).toBe(600);
        expect(answer.result).toBe('pass');
        expect(answer.concerns).toEqual([]);
    });
});
