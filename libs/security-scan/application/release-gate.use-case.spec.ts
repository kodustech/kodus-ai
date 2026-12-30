import { ReleaseGateUseCase } from './release-gate.use-case';

const key = { id: '123', platform: 'GITHUB', host: 'github.com' };
const cleanReport = {
    uuid: 'r1',
    readGaps: [],
    liveKeys: 0,
    agentHigh: 0,
    failedAccounts: 0,
    packagesRead: true,
};

describe('ReleaseGateUseCase', () => {
    afterEach(() => jest.useRealTimers());

    const build = (evidence: unknown, schedule: unknown = null) => {
        const scans = {
            findLatestCodeScan: jest.fn().mockResolvedValue(null),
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
            { find: jest.fn().mockResolvedValue(schedule) } as any,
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
        const uc = build(cleanReport);
        (uc as any).scans.findLatestCodeScan.mockResolvedValue({
            uuid: 's1',
            status: 'completed',
            repository: key,
            finishedAt: '2026-01-01T00:00:00Z',
            coverage: {},
        });
        const answer = await check(uc);
        expect(answer.scan?.ageSeconds).toBe(600);
        expect(answer.result).toBe('pass');
        expect(answer.concerns).toEqual([]);
    });

    it('does not pass a repository whose packages no scan listed', async () => {
        const uc = build(null);
        (uc as any).scans.findLatestCodeScan.mockResolvedValue({
            uuid: 's1',
            status: 'completed',
            repository: key,
            coverage: {},
        });
        const answer = await check(uc);
        expect(answer).toMatchObject({
            result: 'unknown',
            reason: 'report-not-clean',
        });
        expect(answer.concerns.map((c) => c.code)).toEqual([
            'dependencies-unchecked',
        ]);
    });

    describe('schedule-failing concern', () => {
        const codeScan = {
            uuid: 's1',
            status: 'completed',
            repository: key,
            finishedAt: '2026-01-01T00:00:00Z',
            coverage: {},
        };
        const run = async (schedule: unknown) => {
            const uc = build(cleanReport, schedule);
            (uc as any).scans.findLatestCodeScan.mockResolvedValue(codeScan);
            return check(uc);
        };

        it('turns a pass into unknown when the enabled schedule failed to start', async () => {
            const answer = await run({
                enabled: true,
                lastErrorCode: 'start-failed',
                lastError: 'x',
            });
            expect(answer).toMatchObject({
                result: 'unknown',
                reason: 'report-not-clean',
            });
            expect(answer.concerns).toEqual([
                {
                    code: 'schedule-failing',
                    note: 'The scheduled deep scan did not start its last run. Open Schedules in Deep Scan.',
                },
            ]);
        });

        it('ignores a wait for room, a disabled schedule and none', async () => {
            for (const schedule of [
                { enabled: true, lastError: 'busy, tries again at 04:00 UTC.' },
                { enabled: false, lastErrorCode: 'start-failed' },
                null,
            ])
                expect((await run(schedule)).result).toBe('pass');
        });
    });
});
