jest.mock('./security-scan-engine', () => ({
    SecurityScanEngine: jest.fn(),
}));
jest.mock(
    '@libs/code-review/infrastructure/agents/collaborators/model-factory',
    () => ({
        resolveReviewAgentModel: jest.fn(async () => ({
            byokConfig: {
                provider: 'openai_compatible',
                model: 'deepseek-v4-flash',
            },
            main: {
                role: 'main',
                modelName: 'openai_compatible:deepseek-v4-flash',
            },
        })),
    }),
);

import { SecurityScanEngine } from './security-scan-engine';
import { admitRequest } from '@libs/llm/usage-meter';
import { reportSample } from './instruction-review';
import { LLM } from '@libs/llm/llm';
import {
    ScanFailure,
    SecurityScanJobProcessor,
    buildIssueDescription,
    scanErrorMessage,
    withFoldingReserve,
} from './security-scan-job.processor';
import { SecurityScanStatus } from '../domain/security-scan.types';
import { resolveReviewAgentModel } from '@libs/code-review/infrastructure/agents/collaborators/model-factory';
import { SCAN_NEEDS_BYOK_MESSAGE } from './scan-model';
import {
    SCAN_MOSTLY_FAILED_MESSAGE,
    SCAN_NO_AREA_EXAMINED_MESSAGE,
    SCAN_NO_PROGRESS_MESSAGE,
} from '../domain/scan-failure';
import { ownFingerprintOf } from '../domain/finding-fingerprint';
import { WorkflowType } from '@libs/core/workflow/domain/enums/workflow-type.enum';
import { JobStatus } from '@libs/core/workflow/domain/enums/job-status.enum';
import { SlicePreemptedError } from '@libs/core/workflow/domain/errors/slice-preempted.error';

const scanRecord = (overrides = {}) => ({
    uuid: 'scan-1',
    organizationId: 'org-1',
    teamId: 'team-1',
    repository: {
        id: 'repo-1',
        name: 'shop',
        fullName: 'acme/shop',
        platform: 'GITHUB',
        host: 'github.com',
        defaultBranch: 'main',
    },
    status: SecurityScanStatus.QUEUED,
    budget: { maxUsd: 10 },
    spend: { usd: 0, inputTokens: 0, outputTokens: 0, requests: 0 },
    units: [],
    progress: [],
    createdAt: '',
    updatedAt: '',
    ...overrides,
});

const finding = {
    unitId: 'u1',
    vulnerabilityClass: 'authz' as const,
    cwe: 'CWE-639',
    title: 'Any user reads any order',
    description: 'The id from the path loads any order.',
    severity: 'high' as const,
    filePath: 'src/orders.controller.ts',
    startLine: 7,
    endLine: 7,
    language: 'typescript',
    symbol: 'OrdersController.findOne',
    attackPath: [
        { file: 'src/orders.controller.ts', line: 5, note: 'id from path' },
    ],
};

function setup(engineResult: any, scan = scanRecord()) {
    const scans = {
        findById: jest.fn(async () => scan),
        update: jest.fn(async (..._args: unknown[]) => scan),
        claim: jest.fn(async (..._args: unknown[]) => scan as any),
        recordUnit: jest.fn(async (..._args: unknown[]) => true),
        findCoverage: jest.fn(async (..._args: unknown[]) => [] as any[]),
        recordCoverage: jest.fn(async (..._args: unknown[]) => undefined),
    };
    const jobRepository = {
        findOne: jest.fn(async () => ({
            payload: {
                scanId: 'scan-1',
                organizationAndTeamData: {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                },
            },
        })),
        update: jest.fn(),
    };
    const jobQueue = { enqueue: jest.fn() };
    const sandbox = {
        type: 'e2b',
        repoDir: '/repo',
        run: jest.fn(async () => ({ stdout: 'abc123\n', exitCode: 0 })),
        remoteCommands: {
            read: jest.fn(async () => {
                throw new Error('none');
            }),
        },
        cleanup: jest.fn(),
    };
    const leaseManager = { acquire: jest.fn(async () => ({ sandbox })) };
    const codeManagementService = {
        getCloneParams: jest.fn(async () => ({
            url: 'https://github.com/acme/shop.git',
            auth: { token: 't' },
        })),
    };
    const pricingResolver = {
        resolve: jest.fn(async () => ({
            priced: true,
            rates: {
                input: { default: 1e-6 },
                output: { default: 1e-6 },
                cacheRead: { default: 0 },
                cacheWrite: { default: 0 },
            },
        })),
    };
    const spendLimitConfig = { getConfig: jest.fn(async () => null) };
    const issuesService = {
        upsertScanFinding: jest.fn(async () => ({ outcome: 'created' })),
        resolveUnseenScanFindings: jest.fn(async () => 2),
        findScanFindingProofsBefore: jest.fn(
            async (..._args: unknown[]) => [] as any[],
        ),
        recordScanFindingsSeenAt: jest.fn(async (..._args: unknown[]) => {}),
        markScanFindingsSeen: jest.fn(async (..._args: unknown[]) => ({
            sighted: 0,
            reopened: 0,
        })),
        findOpenScanFindings: jest.fn(
            async (..._args: unknown[]) => [] as any[],
        ),
        findOpenScanFindingAreas: jest.fn(async () => [
            { filePath: 'src/orders.ts', vulnerabilityClass: 'authz' },
        ]),
        addScanFindingOccurrence: jest.fn(
            async (..._args: unknown[]) => ({ outcome: 'merged' }) as any,
        ),
        foldScanIssueInto: jest.fn(async (..._args: unknown[]) => true),
        markScanIssuesConsolidated: jest.fn(
            async (..._args: unknown[]) => undefined,
        ),
    };
    const kodyIssuesManagement = {
        clearIssuesCache: jest.fn(async () => undefined),
    };
    const decisions = { insert: jest.fn(async () => ({ seq: 1 })) };

    (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
        run: jest.fn(async (params: any) => {
            await params.onPlanned?.([], ['typescript']);
            for (const [
                progress,
                findings,
                sighted,
                covered,
            ] of engineResult.unitEvents ?? []) {
                await params.onUnitDone(progress, findings, sighted, covered);
            }
            return engineResult.result;
        }),
    }));

    const linkedRepositories = {
        scope: jest.fn(async (..._args: unknown[]) => undefined as any),
        prepare: jest.fn(async () => ({ snapshots: [], partial: false })),
        compare: jest.fn(async () => ({ partial: false, serviceLinks: [] })),
        access: jest.fn(async (..._args: unknown[]) => undefined as any),
    };
    const processor = new SecurityScanJobProcessor(
        jobRepository as any,
        jobQueue as any,
        scans as any,
        leaseManager as any,
        codeManagementService as any,
        {} as any,
        pricingResolver as any,
        spendLimitConfig as any,
        issuesService as any,
        kodyIssuesManagement as any,
        linkedRepositories as any,
        undefined,
        undefined,
        undefined,
        decisions as any,
    );

    return {
        decisions,
        processor,
        linkedRepositories,
        scans,
        jobQueue,
        issuesService,
        sandbox,
        kodyIssuesManagement,
        leaseManager,
        pricingResolver,
        jobRepository,
    };
}

const lastUpdate = (scans: { update: jest.Mock }) =>
    (scans.update.mock.calls.at(-1) as unknown[])[1] as any;

const finishedResult = (overrides = {}) => ({
    units: [{ id: 'u1' }],
    progress: [{ unitId: 'u1', state: 'done', findings: 1 }],
    findings: [finding],
    languages: ['typescript'],
    finished: true,
    stoppedByBudget: false,
    examinedFiles: ['src/orders.controller.ts'],
    examinedByClass: [
        {
            vulnerabilityClass: 'authz',
            filePaths: ['src/orders.controller.ts'],
        },
    ],
    ...overrides,
});

describe('SecurityScanJobProcessor', () => {
    async function trackRecord(scans: ReturnType<typeof setup>['scans']) {
        const record = await scans.findById();
        scans.update.mockImplementation(async (_id, changes) =>
            Object.assign(record, changes),
        );
        scans.findById.mockImplementation(async () => record);
    }
    it('reviews policies without report focus and keeps unsupported claims out of the per-policy summary', async () => {
        const { processor, scans } = setup(
            {},
            scanRecord({
                analyses: ['supply'],
                requestedBy: { userId: 'owner' },
                contextProfile: 'repository',
                businessPolicies: ['Retain backups'],
            }),
        );
        await trackRecord(scans);
        const run = jest
            .spyOn(LLM, 'run')
            .mockResolvedValueOnce({ supply: 'No inventory.' } as never)
            .mockResolvedValueOnce({
                summary: 'Insufficient data',
                limitations: 'No backup data',
                policies: [
                    {
                        index: 0,
                        citations: [],
                        summary: 'Unsupported claim',
                        limitations: 'No backup records',
                    },
                ],
            } as never);
        try {
            await processor.process('job-1');
            expect(run).toHaveBeenCalledTimes(2);
            expect(run.mock.calls[1][0].user).toContain('Retain backups');
            expect(await scans.findById()).toMatchObject({
                status: SecurityScanStatus.COMPLETED,
                instructionReview: {
                    policies: [
                        {
                            summary: '',
                            evidence: [],
                            limitations: 'No backup records',
                        },
                    ],
                },
            });
        } finally {
            run.mockRestore();
        }
    });

    it('adds a single optional report to an inventory run without changing inventory', async () => {
        const { processor, scans } = setup(
            {},
            scanRecord({
                analyses: ['supply'],
                requestedBy: { userId: 'owner' },
                contextProfile: 'repository',
                customInstructions: 'Explain the release policy',
            }),
        );
        await trackRecord(scans);
        const review = { supply: 'No matching files.' };
        const instructionReview = {
            summary: 'No release records.',
            limitations: 'No deployment evidence.',
        };
        const run = jest
            .spyOn(LLM, 'run')
            .mockResolvedValueOnce(review as never)
            .mockResolvedValueOnce(instructionReview as never);
        try {
            await processor.process('job-1');
            expect(run).toHaveBeenCalledTimes(2);
            expect(run.mock.calls[0][0].user).not.toContain(
                'Explain the release policy',
            );
            expect(run.mock.calls[1][0].user).toContain(
                'Explain the release policy',
            );
            expect(await scans.findById()).toMatchObject({
                status: SecurityScanStatus.COMPLETED,
                applicationReport: { review },
                instructionReview,
            });
        } finally {
            run.mockRestore();
        }
    });
    it.each(['supply', 'infrastructure'])(
        'reviews %s with the configured model without issue reconciliation',
        async (analysis) => {
            const { processor, scans, pricingResolver, issuesService } = setup(
                {},
                scanRecord({
                    analyses: [analysis],
                    requestedBy: { userId: 'owner' },
                    contextProfile: 'repository',
                }),
            );
            await trackRecord(scans);
            const review = { [analysis]: 'No matching files in the sample.' };
            const run = jest
                .spyOn(LLM, 'run')
                .mockResolvedValue(review as never);
            try {
                await processor.process('job-1');
                expect(lastUpdate(scans).status).toBe(
                    SecurityScanStatus.COMPLETED,
                );
                expect(await scans.findById()).toMatchObject({
                    status: SecurityScanStatus.COMPLETED,
                    applicationReport: { review },
                });
                expect(run).toHaveBeenCalledWith(
                    expect.objectContaining({
                        user: expect.stringMatching(/^`{3}\n\{.*\}\n`{3}$/),
                    }),
                );
                expect(pricingResolver.resolve).toHaveBeenCalled();
                expect(run).toHaveBeenCalledTimes(1);
            } finally {
                run.mockRestore();
            }
            expect(
                issuesService.resolveUnseenScanFindings,
            ).not.toHaveBeenCalled();
            expect(issuesService.upsertScanFinding).not.toHaveBeenCalled();
        },
    );
    it('keeps inventory but fails when a combined response omits a selected analysis', async () => {
        const { processor, scans } = setup(
            {},
            scanRecord({
                analyses: ['supply', 'infrastructure'],
                requestedBy: { userId: 'owner' },
                contextProfile: 'repository',
            }),
        );
        await trackRecord(scans);
        const run = jest
            .spyOn(LLM, 'run')
            .mockResolvedValue({ supply: 'Only one section' } as never);
        try {
            await processor.process('job-1');
            expect(run).toHaveBeenCalledTimes(1);
            const saved = await scans.findById();
            expect(saved).toMatchObject({
                status: SecurityScanStatus.FAILED,
                applicationReport: {
                    sources: [{ repository: { id: 'repo-1' } }],
                },
            });
            expect(saved).not.toHaveProperty('applicationReport.review');
        } finally {
            run.mockRestore();
        }
    });
    it('runs the code scan when the inventory summary comes back empty', async () => {
        const { processor, scans } = setup(
            { result: finishedResult() },
            scanRecord({
                analyses: ['code', 'supply'],
                requestedBy: { userId: 'owner' },
                contextProfile: 'repository',
            }),
        );
        await trackRecord(scans);
        const empty = Object.assign(new Error('No output generated.'), {
            name: 'AI_NoOutputGeneratedError',
        });
        const run = jest.spyOn(LLM, 'run').mockRejectedValue(empty);
        try {
            await processor.process('job-1');
            const saved = await scans.findById();
            expect(saved).toMatchObject({
                status: SecurityScanStatus.COMPLETED,
                applicationReport: { reviewSkipped: 'unavailable' },
            });
            expect(saved).not.toHaveProperty('applicationReport.review');
            expect(
                run.mock.calls.filter(
                    ([req]) => req.runName === 'deep-scan.inventory-review',
                ),
            ).toHaveLength(1);
        } finally {
            run.mockRestore();
        }
    });
    it('still fails a code scan on an unexpected summary error', async () => {
        const { processor, scans } = setup(
            { result: finishedResult() },
            scanRecord({
                analyses: ['code', 'supply'],
                requestedBy: { userId: 'owner' },
                contextProfile: 'repository',
            }),
        );
        await trackRecord(scans);
        const run = jest
            .spyOn(LLM, 'run')
            .mockRejectedValue(new TypeError('x is undefined'));
        try {
            await processor.process('job-1');
            const saved = await scans.findById();
            expect(saved).toMatchObject({ status: SecurityScanStatus.FAILED });
            expect(saved).not.toHaveProperty('applicationReport.reviewSkipped');
        } finally {
            run.mockRestore();
        }
    });
    it('writes no issue from a slice still running after its job timed out', async () => {
        const { processor, issuesService, scans } = setup({});
        let resume!: () => void;
        const paused = new Promise<void>((r) => (resume = r));
        let unitDone!: Promise<unknown>;
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async (params: any) => {
                await paused;
                unitDone = params
                    .onUnitDone(
                        { unitId: 'u1', state: 'pending', findings: 0 },
                        [finding],
                        [{ ...finding, fingerprint: 'fp-old' }],
                    )
                    .catch((e: Error) => e);
                await unitDone;
                return finishedResult();
            }),
        }));
        const timeout = new AbortController();

        const processed = processor.process('job-1', timeout.signal);
        await new Promise((r) => setImmediate(r));
        timeout.abort();
        await processed;
        // The slice goes on in the background, past the job's end.
        resume();
        await new Promise((r) => setImmediate(r));
        await unitDone;

        expect(issuesService.upsertScanFinding).not.toHaveBeenCalled();
        expect(issuesService.markScanFindingsSeen).not.toHaveBeenCalled();
        expect(scans.recordUnit).not.toHaveBeenCalled();
    });

    it('releases the sandbox and leaves the scan running when the slice is preempted', async () => {
        const { processor, scans, sandbox, jobRepository } = setup({
            result: finishedResult(),
        });
        let started!: () => void;
        const running = new Promise<void>((r) => (started = r));
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async () => {
                started();
                return new Promise(() => undefined);
            }),
        }));
        const abort = new AbortController();
        const processed = processor.process('job-1', abort.signal);
        await running;
        abort.abort(new SlicePreemptedError());
        await expect(processed).rejects.toBeInstanceOf(SlicePreemptedError);
        expect(sandbox.cleanup).toHaveBeenCalled();
        expect(
            scans.update.mock.calls.some(
                (call) =>
                    (call[1] as { status?: string })?.status ===
                    SecurityScanStatus.FAILED,
            ),
        ).toBe(false);
        expect(
            jobRepository.update.mock.calls.some(
                (call) =>
                    (call[1] as { status?: string })?.status ===
                    JobStatus.FAILED,
            ),
        ).toBe(false);
    });

    it('starts a slice from what the one before may have been billed, when it died with requests in flight', async () => {
        const committed = {
            usd: 0.02,
            inputTokens: 4_000,
            outputTokens: 6_000,
            requests: 1,
        };
        const { processor, scans } = setup(
            { result: finishedResult() },
            scanRecord({ committedSpend: committed } as any),
        );
        (scans as any).raiseCommittedSpend = jest.fn(async () => undefined);
        let startedAt: unknown;
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async (params: any) => {
                startedAt = params.meter.snapshot();
                await params.meter.admit({
                    inputTokens: 10,
                    inputTokensUpperBound: 10,
                    maxOutputTokens: 10,
                });
                return finishedResult();
            }),
        }));

        await processor.process('job-1');

        expect(startedAt).toEqual(committed);
        // Each request's reservation goes on record before it leaves.
        expect((scans as any).raiseCommittedSpend).toHaveBeenCalledWith(
            'scan-1',
            expect.objectContaining({
                inputTokens: 4_010,
                outputTokens: 6_010,
            }),
            'job-1',
            // Really spent so far: the request in flight is not in it.
            expect.objectContaining({
                inputTokens: 4_000,
                outputTokens: 6_000,
            }),
        );
    });

    it('stores a finding found again under the issue it is, and records that identity for a resumed scan', async () => {
        const { processor, issuesService, scans } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [{ ...finding, storedAs: 'fp-open' }],
                ],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        expect(issuesService.upsertScanFinding).toHaveBeenCalledWith(
            expect.objectContaining({
                fingerprint: 'fp-open',
                startLine: finding.startLine,
            }),
        );
        const [, , , reported] = scans.recordUnit.mock.calls[0] as unknown as [
            unknown,
            unknown,
            unknown,
            any[],
        ];
        expect(reported.map((r) => r.fingerprint)).toEqual(['fp-open']);
    });

    it('writes an expired entry once when a dismissal past its review date reopens the issue', async () => {
        const { processor, issuesService, decisions } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [{ ...finding, storedAs: 'fp-open' }],
                ],
            ],
            result: finishedResult(),
        });
        issuesService.upsertScanFinding.mockResolvedValueOnce({
            issue: { uuid: 'issue-1' },
            outcome: 'reopened',
            dismissalLapsed: { until: '2030-01-01T23:59:59.999Z' },
        } as any);

        await processor.process('job-1');

        expect(decisions.insert).toHaveBeenCalledTimes(1);
        expect(decisions.insert).toHaveBeenCalledWith(
            expect.objectContaining({
                subject: { kind: 'issue', key: 'issue-1' },
                action: 'expired',
                by: 'system',
            }),
        );
    });

    it('refreshes an issue a finding is stored as, without first marking it sighted', async () => {
        const { processor, issuesService } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [{ ...finding, storedAs: 'fp-x' }],
                    [
                        { ...finding, fingerprint: 'fp-x' },
                        { ...finding, fingerprint: 'fp-y' },
                    ],
                ],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        // Marked first, the write would read it as a second weakness.
        expect(issuesService.markScanFindingsSeen).toHaveBeenCalledWith(
            expect.objectContaining({
                fingerprints: ['fp-y'],
                foundAgain: true,
            }),
        );
    });

    it('stores the short text of a finding', async () => {
        const summary = {
            impact: 'Any customer can read the orders of others.',
            fix: 'Filter by the caller in findOne.',
        };
        const { processor, issuesService } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [{ ...finding, summary }],
                ],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        expect(issuesService.upsertScanFinding).toHaveBeenCalledWith(
            expect.objectContaining({
                evidence: expect.objectContaining({ summary }),
            }),
        );
    });

    it('stores the code a finding was checked against', async () => {
        const provenAt = {
            commitSha: 'abc123',
            files: [{ path: 'src/orders.controller.ts', blob: 'b1' }],
        };
        const { processor, issuesService } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [{ ...finding, provenAt }],
                ],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        expect(issuesService.upsertScanFinding).toHaveBeenCalledWith(
            expect.objectContaining({
                evidence: expect.objectContaining({ provenAt }),
            }),
        );
    });

    it('records what this checkout holds of the files an earlier proof was made on, though no unit read them', async () => {
        const { processor, issuesService, sandbox } = setup({
            unitEvents: [],
            result: finishedResult(),
        });
        issuesService.findScanFindingProofsBefore.mockResolvedValueOnce([
            {
                fingerprint: 'fp-old',
                provenAt: {
                    commitSha: 'c0',
                    files: [
                        { path: 'src/orders.controller.ts', blob: 'b1' },
                        { path: 'src/gone.ts', blob: 'g1' },
                    ],
                },
            },
        ]);
        const listing =
            [
                '100644 b2 0\tsrc/orders.controller.ts',
                '100644 c1 0\tsrc/other.ts',
            ].join('\u0000') + '\u0000';
        sandbox.run.mockImplementation((async (params: any) =>
            String(params?.command ?? params).includes('ls-files')
                ? { stdout: listing, exitCode: 0 }
                : { stdout: 'abc123\n', exitCode: 0 }) as any);

        await processor.process('job-1');

        expect(issuesService.findScanFindingProofsBefore).toHaveBeenCalledWith(
            expect.objectContaining({ commitSha: 'abc123' }),
        );
        expect(issuesService.recordScanFindingsSeenAt).toHaveBeenCalledWith(
            expect.objectContaining({
                commitSha: 'abc123',
                seenAt: {
                    'fp-old': {
                        commitSha: 'abc123',
                        files: [
                            { path: 'src/orders.controller.ts', blob: 'b2' },
                        ],
                    },
                },
            }),
        );
    });

    it('writes no issue once another job holds the scan', async () => {
        const { processor, issuesService, scans } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [finding],
                    [{ ...finding, fingerprint: 'fp-old' }],
                ],
            ],
            result: finishedResult(),
        });
        // Claimed at the start, then lost.
        scans.claim
            .mockResolvedValueOnce(scanRecord() as any)
            .mockResolvedValue(null);

        await processor.process('job-1');

        expect(issuesService.upsertScanFinding).not.toHaveBeenCalled();
        expect(issuesService.markScanFindingsSeen).not.toHaveBeenCalled();
    });

    it('has the secrets lens judge every place the sweep found a credential', async () => {
        const { processor, sandbox } = setup({
            unitEvents: [],
            result: finishedResult(),
        });
        const key = 'AKIA' + 'Z3K9QW7XTRB2M4PL';
        (sandbox.run as jest.Mock).mockImplementation(async (command: any) =>
            String(command).startsWith('( rg ')
                ? {
                      stdout: `/repo/.env:2:${key}\nkodus-rg-exit:0\n`,
                      exitCode: 0,
                  }
                : { stdout: 'abc123\n', exitCode: 0 },
        );

        await processor.process('job-1');

        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(engine.run.mock.calls[0][0].revisit).toEqual([
            { filePath: 'src/orders.ts', vulnerabilityClass: 'authz' },
            { filePath: '.env', vulnerabilityClass: 'secret_identity' },
        ]);
        expect(JSON.stringify(engine.run.mock.calls[0][0])).not.toContain(key);
    });

    it('lets the auditors read the linked repositories the owner may, when the scan includes them', async () => {
        const { processor, linkedRepositories, sandbox } = setup(
            { unitEvents: [], result: finishedResult() },
            scanRecord({ includeLinkedRepositories: true }),
        );
        const scope = [
            { id: 'repo-1', platform: 'GITHUB', host: 'github.com' },
        ];
        const access = { list: () => [] };
        linkedRepositories.scope.mockResolvedValue(scope);
        linkedRepositories.access.mockResolvedValue(access);

        await processor.process('job-1');

        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(linkedRepositories.access.mock.calls[0].slice(0, 3)).toEqual([
            expect.objectContaining({ uuid: 'scan-1' }),
            scope,
            sandbox,
        ]);
        expect(engine.run.mock.calls[0][0].linkedRepoAccess).toBe(access);
    });

    it('gives the auditors only the scanned repository by default', async () => {
        const { processor, linkedRepositories } = setup({
            unitEvents: [],
            result: finishedResult(),
        });
        await processor.process('job-1');
        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(linkedRepositories.access).not.toHaveBeenCalled();
        expect(engine.run.mock.calls[0][0].linkedRepoAccess).toBeUndefined();
    });

    it('stores each finding as an issue, resolves what was not seen again and completes', async () => {
        const {
            processor,
            scans,
            issuesService,
            sandbox,
            kodyIssuesManagement,
            leaseManager,
        } = setup({
            unitEvents: [
                [{ unitId: 'u1', state: 'done', findings: 1 }, [finding]],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        expect(issuesService.upsertScanFinding).toHaveBeenCalledWith(
            expect.objectContaining({
                fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
                label: 'security',
                cwe: 'CWE-639',
                lastSeenScanId: 'scan-1',
                // What the sandbox checked out: the issue links there.
                lastSeenCommitSha: 'abc123',
                symbol: 'OrdersController.findOne',
            }),
        );
        // A new plan reads the repository's open findings again.
        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(engine.run.mock.calls[0][0].revisit).toEqual([
            { filePath: 'src/orders.ts', vulnerabilityClass: 'authz' },
        ]);
        expect(issuesService.findOpenScanFindingAreas).toHaveBeenCalledWith({
            organizationId: 'org-1',
            repositoryPlatform: 'GITHUB',
            repositoryHost: 'github.com',
            repositoryId: 'repo-1',
        });
        expect(issuesService.resolveUnseenScanFindings).toHaveBeenCalledWith({
            organizationId: 'org-1',
            repositoryPlatform: 'GITHUB',
            repositoryHost: 'github.com',
            repositoryId: 'repo-1',
            scanId: 'scan-1',
            examined: [
                {
                    vulnerabilityClass: 'authz',
                    filePaths: ['src/orders.controller.ts'],
                },
            ],
            trackedFiles: undefined,
            scanStartedAt: expect.any(String),
        });
        const last = lastUpdate(scans);
        expect(last).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.COMPLETED,
                outcome: expect.objectContaining({ created: 1, resolved: 2 }),
            }),
        );
        expect(kodyIssuesManagement.clearIssuesCache).toHaveBeenCalledWith(
            'org-1',
        );
        // The lease manager only takes org:repo:<slot> keys.
        const [key] = leaseManager.acquire.mock.calls[0] as unknown as [string];
        expect(key.split(':')).toHaveLength(3);
        expect(sandbox.cleanup).toHaveBeenCalled();
    });

    it('marks a scan stopped by its budget, still resolving only what it examined', async () => {
        const { processor, scans, issuesService } = setup({
            result: finishedResult({
                finished: false,
                stoppedByBudget: true,
                examinedFiles: [],
                examinedByClass: [],
                trackedFiles: ['src/orders.controller.ts'],
                progress: [
                    { unitId: 'u1', state: 'skipped_budget', findings: 0 },
                ],
            }),
        });

        await processor.process('job-1');

        // Nothing examined, but a file gone from the branch is gone.
        expect(issuesService.resolveUnseenScanFindings).toHaveBeenCalledWith(
            expect.objectContaining({
                examined: [],
                trackedFiles: ['src/orders.controller.ts'],
            }),
        );
        expect(lastUpdate(scans).status).toBe(
            SecurityScanStatus.STOPPED_BY_BUDGET,
        );
    });

    it.each([
        ['stopped at its limit', { stoppedByBudget: true }, 'budget'],
        ['could not run the step', {}, 'failed'],
    ])(
        'says attack chains were not looked for when the scan %s',
        async (_name, result, expected) => {
            const risk = (line: number) => ({
                rule: 'repository-secret',
                severity: 'high',
                path: 'src/config.ts',
                line,
                facts: ['AWS access key'],
            });
            const record = scanRecord();
            const { processor, scans } = setup(
                { result: finishedResult(result) },
                {
                    ...record,
                    applicationReport: {
                        sources: [
                            {
                                repository: record.repository,
                                packages: [],
                                resources: [],
                                partial: false,
                                secretRisks: [risk(1), risk(2)],
                            },
                        ],
                        buckets: [],
                        review: { infrastructure: 'ok' },
                    },
                } as any,
            );
            await processor.process('job-1');
            expect(lastUpdate(scans).applicationReport?.chainsSkipped).toBe(
                expected,
            );
        },
    );

    it('passes a request the slice gave up on to the next slice, at its reservation', async () => {
        const { processor, scans, jobQueue } = setup({});
        (scans as any).raiseCommittedSpend = jest.fn(async () => undefined);
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async (params: any) => {
                // The plan timed out with its request still at the provider.
                await params.meter.admit({
                    inputTokens: 1_000,
                    inputTokensUpperBound: 1_000,
                    maxOutputTokens: 1_000,
                });
                await params.onPlanned?.([{ id: 'u1' }], ['typescript']);
                return {
                    ...finishedResult(),
                    finished: false,
                    progress: [{ unitId: 'u1', state: 'pending', findings: 0 }],
                };
            }),
        }));

        await processor.process('job-1');

        expect(jobQueue.enqueue).toHaveBeenCalled();
        const handoff = (
            scans.update.mock.calls as unknown as [string, any][]
        ).find(([, c]) => c.status === SecurityScanStatus.QUEUED)![1];
        expect(handoff.spend).toEqual(
            expect.objectContaining({ inputTokens: 0, outputTokens: 0 }),
        );
        // What the next slice starts from: never the spend alone.
        expect(handoff.committedSpend).toEqual(
            expect.objectContaining({
                inputTokens: 1_000,
                outputTokens: 1_000,
            }),
        );
    });

    it('hands the rest to a new job when the sandbox time runs out', async () => {
        const earlier = {
            vulnerabilityClass: 'ssrf',
            title: 'Server fetches any URL',
            description: 'd',
            severity: 'high',
            filePath: 'src/research.ts',
            startLine: 15,
            endLine: 16,
        };
        const { processor, scans, jobQueue, issuesService } = setup(
            {
                unitEvents: [
                    [{ unitId: 'u1', state: 'done', findings: 1 }, [finding]],
                ],
                result: finishedResult({
                    finished: false,
                    progress: [
                        { unitId: 'u1', state: 'done', findings: 0 },
                        { unitId: 'u2', state: 'pending', findings: 0 },
                    ],
                }),
            },
            scanRecord({ reported: [earlier] }),
        );

        await processor.process('job-1');

        // The next job dedups against what this one and the ones before it reported.
        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(engine.run.mock.calls[0][0].reported).toEqual([earlier]);
        // Each unit appends what it reported, in the same write as its progress.
        const unitUpdate = scans.recordUnit.mock.calls[0] as any;
        expect(unitUpdate[1]).toEqual({
            unitId: 'u1',
            state: 'done',
            findings: 1,
        });
        expect(unitUpdate[3]).toEqual([
            expect.objectContaining({
                // The issue it was stored as, for a scan that carries it on.
                fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
                filePath: finding.filePath,
                startLine: finding.startLine,
                vulnerabilityClass: finding.vulnerabilityClass,
            }),
        ]);

        expect(jobQueue.enqueue).toHaveBeenCalledWith(
            expect.objectContaining({
                workflowType: WorkflowType.SECURITY_SCAN,
                payload: expect.objectContaining({ scanId: 'scan-1' }),
            }),
        );
        // Nothing is resolved until the whole scan has run.
        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
        // Waiting for the next worker: queued, so the wait is not read as a
        // stopped worker.
        expect(lastUpdate(scans).status).toBe(SecurityScanStatus.QUEUED);
    });

    it('does nothing for a scan that already finished', async () => {
        const { processor, scans } = setup(
            { result: finishedResult() },
            scanRecord({ status: SecurityScanStatus.COMPLETED }),
        );

        await processor.process('job-1');

        expect(scans.update).not.toHaveBeenCalled();
    });

    it('reads the commit the first slice read when it continues a scan', async () => {
        const { processor, leaseManager } = setup(
            { result: finishedResult() },
            scanRecord({ commitSha: 'first-sha' }),
        );

        await processor.process('job-1');

        const [, , , cloneParams] = leaseManager.acquire.mock
            .calls[0] as unknown as any[];
        expect(cloneParams.checkoutSha).toBe('first-sha');
    });

    it('maps the repository again when the branch moved past an inherited plan', async () => {
        const { processor, scans } = setup(
            { result: finishedResult() },
            scanRecord({
                planCommitSha: 'old-sha',
                units: [{ id: 'u1' }],
                progress: [{ unitId: 'u1', state: 'done', findings: 0 }],
            }),
        );

        await processor.process('job-1');

        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(engine.run.mock.calls[0][0]).toEqual(
            expect.objectContaining({ units: [], progress: [] }),
        );
        expect(scans.update).toHaveBeenCalledWith(
            'scan-1',
            expect.objectContaining({
                commitSha: 'abc123',
                units: [],
                progress: [],
                reported: [],
            }),
            undefined,
            expect.objectContaining({ ownedBy: 'job-1' }),
        );
    });

    it('fails a first job that cannot read HEAD, keeping the inherited plan and what it reported', async () => {
        const reported = [
            {
                vulnerabilityClass: 'authz',
                filePath: 'src/a.ts',
                fingerprint: 'fp-a',
            },
        ];
        const { processor, scans, sandbox } = setup(
            { result: finishedResult() },
            scanRecord({
                planCommitSha: 'plan-sha',
                units: [{ id: 'u1' }] as any,
                reported: reported as any,
            }),
        );
        const run = sandbox.run.getMockImplementation() as any;
        (sandbox.run as jest.Mock).mockImplementation(
            async (command: string) =>
                command.includes('rev-parse HEAD')
                    ? { stdout: '', exitCode: 128 }
                    : run(command),
        );

        const engines = (SecurityScanEngine as unknown as jest.Mock).mock.calls
            .length;
        await processor.process('job-1');

        // Nothing tied to a commit runs; nothing of the plan is wiped.
        expect(
            (SecurityScanEngine as unknown as jest.Mock).mock.calls.length,
        ).toBe(engines);
        expect(scans.update).not.toHaveBeenCalledWith(
            'scan-1',
            expect.objectContaining({ reported: [] }),
        );
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: expect.stringContaining('could not read which commit'),
            }),
        );
    });

    it('fails a slice that neither planned nor moved a unit, instead of queuing it again', async () => {
        const unit = {
            id: 'u1',
            file: 'src/a.ts',
            relatedFiles: [],
            language: 'typescript',
            classes: ['authz'],
            priority: 50,
            reasons: [],
        };
        const { processor, scans, jobQueue } = setup(
            { result: { ...finishedResult(), finished: false, progress: [] } },
            scanRecord({
                commitSha: 'abc123',
                units: [unit] as any,
                progress: [],
            }),
        );
        // A continuation whose setup took the whole slice: no unit started.
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async () => ({
                ...finishedResult(),
                finished: false,
                progress: [],
            })),
        }));

        await processor.process('job-1');

        expect(jobQueue.enqueue).not.toHaveBeenCalled();
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: expect.stringContaining('made no progress'),
            }),
        );
    });

    it('fails a slice of an inherited plan that reached no unit, though every unit comes back pending', async () => {
        const unit = (id: string) => ({
            id,
            file: `src/${id}.ts`,
            relatedFiles: [],
            language: 'typescript',
            classes: ['authz'],
            priority: 50,
            reasons: [],
        });
        const { processor, scans, jobQueue } = setup(
            { result: finishedResult() },
            scanRecord({
                commitSha: 'abc123',
                units: [unit('u1'), unit('u2')] as any,
                progress: [],
            }),
        );
        // The engine lists every unit it never reached as bare pending.
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async () => ({
                ...finishedResult(),
                finished: false,
                progress: [
                    { unitId: 'u1', state: 'pending', findings: 0 },
                    { unitId: 'u2', state: 'pending', findings: 0 },
                ],
            })),
        }));

        await processor.process('job-1');

        expect(jobQueue.enqueue).not.toHaveBeenCalled();
        expect(lastUpdate(scans).error).toBe(SCAN_NO_PROGRESS_MESSAGE);
    });

    it('records what a failed slice spent', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        // The slice spends, then fails before any unit lands.
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async (params: any) => {
                params.meter.record({
                    usage: { inputTokens: 100_000, outputTokens: 5_000 },
                });
                throw new Error('provider exploded');
            }),
        }));

        await processor.process('job-1');

        const failed = lastUpdate(scans);
        expect(failed.status).toBe(SecurityScanStatus.FAILED);
        expect(failed.spend).toEqual(
            expect.objectContaining({
                inputTokens: 100_000,
                outputTokens: 5_000,
            }),
        );
        expect(failed.spend.usd).toBeGreaterThan(0);
    });

    it('stops a job that lost its scan, writing and resolving nothing more', async () => {
        const { processor, scans, issuesService } = setup({
            unitEvents: [[{ unitId: 'u1', state: 'done', findings: 0 }, []]],
            result: finishedResult({ findings: [] }),
        });
        // Claimed, then lost: timed out and failed, or claimed by another job.
        scans.update.mockImplementation(
            async (_id: unknown, _c: unknown, _r: unknown, guard?: any) =>
                guard?.ownedBy && !guard?.orUnowned ? null : ({} as any),
        );

        await processor.process('job-1');

        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
        expect(issuesService.markScanFindingsSeen).not.toHaveBeenCalled();
        // The failure it records lands only if no other job holds the scan.
        expect(lastUpdate(scans).status).toBe(SecurityScanStatus.FAILED);
        expect((scans.update.mock.calls.at(-1) as any[])[3]).toEqual(
            expect.objectContaining({ ownedBy: 'job-1', orUnowned: true }),
        );
    });

    it('resolves nothing for a scan cancelled after its last unit', async () => {
        const { processor, scans, issuesService } = setup({
            unitEvents: [[{ unitId: 'u1', state: 'done', findings: 0 }, []]],
            result: finishedResult({ findings: [] }),
        });
        // Claimed at the start and at the unit; cancelled before the resolve.
        scans.claim
            .mockResolvedValueOnce(scanRecord() as any)
            .mockResolvedValueOnce(scanRecord() as any)
            .mockResolvedValue(null);

        await processor.process('job-1');

        expect(scans.recordUnit).toHaveBeenCalledTimes(1);
        expect(issuesService.markScanFindingsSeen).not.toHaveBeenCalled();
        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
    });

    it('stops at a unit write that matched nothing, cancelled mid-unit', async () => {
        const { processor, scans, issuesService } = setup({
            unitEvents: [
                [{ unitId: 'u1', state: 'done', findings: 0 }, []],
                [{ unitId: 'u2', state: 'done', findings: 1 }, [finding]],
            ],
            result: finishedResult(),
        });
        scans.recordUnit.mockResolvedValueOnce(false);

        await processor.process('job-1');

        expect(scans.recordUnit).toHaveBeenCalledTimes(1);
        expect(issuesService.upsertScanFinding).not.toHaveBeenCalled();
        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
    });

    it('claims the scan for its job before running it', async () => {
        const { processor, scans } = setup({ result: finishedResult() });

        await processor.process('job-1');

        expect(scans.claim).toHaveBeenCalledWith(
            'scan-1',
            'job-1',
            expect.any(Number),
        );
        // Every write of the slice lands only while the job holds it.
        const owned = (scans.update.mock.calls as any[]).filter(
            (c) => c[3]?.ownedBy === 'job-1',
        );
        expect(owned.length).toBe(scans.update.mock.calls.length);
    });

    it('never runs a scan another process ended since it was read', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        // Failed as stale between the read and the start, or another job
        // holds it.
        scans.claim.mockResolvedValue(null);

        const engines = (SecurityScanEngine as unknown as jest.Mock).mock.calls
            .length;
        await processor.process('job-1');

        expect(
            (SecurityScanEngine as unknown as jest.Mock).mock.calls.length,
        ).toBe(engines);
    });

    it('keeps an inherited plan made at the commit it reads', async () => {
        const { processor } = setup(
            { result: finishedResult() },
            scanRecord({
                planCommitSha: 'abc123',
                units: [{ id: 'u1' }],
                progress: [{ unitId: 'u1', state: 'done', findings: 0 }],
            }),
        );

        await processor.process('job-1');

        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(engine.run.mock.calls[0][0].units).toEqual([{ id: 'u1' }]);
    });

    it('starts a new scan at the branch tip', async () => {
        const { processor, leaseManager } = setup({ result: finishedResult() });

        await processor.process('job-1');

        const [, , , cloneParams] = leaseManager.acquire.mock
            .calls[0] as unknown as any[];
        expect(cloneParams.checkoutSha).toBeUndefined();
    });

    it("reads open findings on a scan's first job, carried-on plan or not, and not on its continuations", async () => {
        const unit = {
            id: 'u1',
            file: 'src/a.ts',
            relatedFiles: [],
            language: 'typescript',
            classes: ['authz'],
            priority: 50,
            reasons: [],
        };
        const carried = setup(
            { result: finishedResult() },
            scanRecord({ units: [unit] as any }),
        );
        await carried.processor.process('job-1');
        expect(
            carried.issuesService.findOpenScanFindingAreas,
        ).toHaveBeenCalledTimes(1);

        const continued = setup(
            { result: finishedResult() },
            scanRecord({ units: [unit] as any, commitSha: 'abc123' }),
        );
        await continued.processor.process('job-1');
        expect(
            continued.issuesService.findOpenScanFindingAreas,
        ).not.toHaveBeenCalled();
    });

    it('reads open findings on a later job that still has no plan stored', async () => {
        // The first job stored its commit, then stopped before planning.
        const { processor, issuesService } = setup(
            { result: finishedResult() },
            scanRecord({ commitSha: 'abc123' }),
        );

        await processor.process('job-1');

        expect(issuesService.findOpenScanFindingAreas).toHaveBeenCalledTimes(1);
    });

    it("stores what the plan could not hold, and keeps it on the plan's continuations", async () => {
        const planned = setup({
            result: finishedResult({
                mapFailedLanguages: ['python'],
                filesBeyondPlan: 1,
            }),
        });
        await planned.processor.process('job-1');
        expect(lastUpdate(planned.scans).coverage).toEqual(
            expect.objectContaining({
                mapFailedLanguages: ['python'],
                filesBeyondPlan: 1,
            }),
        );

        // A continuation does not map again: the plan's gaps carry over.
        const continued = setup(
            { result: finishedResult() },
            scanRecord({
                commitSha: 'abc123',
                units: [{ id: 'u1' }] as any,
                coverage: {
                    examinedFiles: [],
                    unitsTotal: 1,
                    unitsDone: 0,
                    unitsFailed: 0,
                    unitsSkippedByBudget: 0,
                    languages: ['python'],
                    mapFailedLanguages: ['python'],
                    filesBeyondPlan: 1,
                },
            }),
        );
        await continued.processor.process('job-1');
        expect(lastUpdate(continued.scans).coverage).toEqual(
            expect.objectContaining({
                mapFailedLanguages: ['python'],
                filesBeyondPlan: 1,
            }),
        );
    });

    it('sights a carried-on finding in an area this scan did not read again, and leaves a reread one to the resolver', async () => {
        const { processor, issuesService } = setup(
            { result: finishedResult() },
            scanRecord({
                reported: [
                    // Its area was not read again: held as found.
                    {
                        vulnerabilityClass: 'authz',
                        title: 'IDOR',
                        filePath: 'src/a.ts',
                        fingerprint: 'fp-held',
                    },
                    // Read again (authz on the controller) and not found: gone.
                    {
                        vulnerabilityClass: 'authz',
                        title: 'IDOR',
                        filePath: './src/orders.controller.ts',
                        fingerprint: 'fp-reread',
                    },
                    // Reported before fingerprints were kept: nothing to sight.
                    {
                        vulnerabilityClass: 'injection',
                        title: 'SQLi',
                        filePath: 'src/b.ts',
                    },
                ] as any,
            }),
        );

        await processor.process('job-1');

        expect(issuesService.markScanFindingsSeen).toHaveBeenLastCalledWith({
            organizationId: 'org-1',
            repositoryPlatform: 'GITHUB',
            repositoryHost: 'github.com',
            repositoryId: 'repo-1',
            fingerprints: ['fp-held'],
            scanId: 'scan-1',
        });
        expect(
            issuesService.markScanFindingsSeen.mock.invocationCallOrder.at(-1),
        ).toBeLessThan(
            issuesService.resolveUnseenScanFindings.mock.invocationCallOrder[0],
        );
    });

    it('sights at once an earlier finding a unit found again, reopening it if resolved since', async () => {
        const { processor, scans, issuesService } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 0 },
                    [],
                    [{ ...finding, fingerprint: 'fp-again' }],
                ],
            ],
            result: finishedResult({ findings: [] }),
        });
        issuesService.markScanFindingsSeen.mockResolvedValueOnce({
            sighted: 2,
            reopened: 1,
        });

        await processor.process('job-1');

        expect(issuesService.markScanFindingsSeen).toHaveBeenCalledWith(
            expect.objectContaining({
                fingerprints: ['fp-again'],
                scanId: 'scan-1',
                foundAgain: true,
            }),
        );
        // Found again: counted as still open, or reopened.
        expect(lastUpdate(scans).outcome).toEqual(
            expect.objectContaining({ reopened: 1, stillOpen: 2 }),
        );
        // And on the scan's record: a scan carrying on this plan holds it
        // too, instead of resolving it in an area it inherits as read.
        const [, , , reported] = scans.recordUnit.mock.calls[0] as unknown as [
            unknown,
            unknown,
            unknown,
            any[],
        ];
        expect(reported.map((r) => r.fingerprint)).toEqual(['fp-again']);
    });

    it("drops a stale plan's reports with it: of another commit, neither compared against nor sighted", async () => {
        const { processor, scans, issuesService } = setup(
            { result: finishedResult({ findings: [] }) },
            scanRecord({
                planCommitSha: 'old-sha',
                units: [{ id: 'u1' }] as any,
                reported: [
                    {
                        vulnerabilityClass: 'authz',
                        filePath: 'src/removed.ts',
                        fingerprint: 'fp-old',
                    },
                ] as any,
            }),
        );

        await processor.process('job-1');

        expect(scans.update).toHaveBeenCalledWith(
            'scan-1',
            expect.objectContaining({ units: [], progress: [], reported: [] }),
            undefined,
            expect.objectContaining({ ownedBy: 'job-1' }),
        );
        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(engine.run.mock.calls[0][0].reported).toEqual([]);
        expect(
            (issuesService.markScanFindingsSeen.mock.calls as any[]).flatMap(
                (c) => c[0].fingerprints,
            ),
        ).not.toContain('fp-old');
    });

    it('does not count inherited areas as a second independent miss', async () => {
        const inherited = [
            { vulnerabilityClass: 'injection', filePaths: ['src/done.ts'] },
        ];
        const { processor, scans, issuesService } = setup(
            { result: finishedResult() },
            scanRecord({
                planCommitSha: 'abc123',
                units: [{ id: 'u1' }] as any,
                coverage: {
                    examinedFiles: [],
                    examinedByClass: [],
                    inheritedExaminedByClass: inherited,
                    unitsTotal: 2,
                    unitsDone: 1,
                    unitsFailed: 0,
                    unitsSkippedByBudget: 0,
                    languages: ['typescript'],
                },
            }),
        );

        await processor.process('job-1');

        expect(issuesService.resolveUnseenScanFindings).toHaveBeenCalledWith(
            expect.objectContaining({
                examined: expect.arrayContaining([
                    {
                        vulnerabilityClass: 'authz',
                        filePaths: ['src/orders.controller.ts'],
                    },
                ]),
            }),
        );
        expect(lastUpdate(scans).coverage.inheritedExaminedByClass).toEqual(
            inherited,
        );
        // The plan's own fake onPlanned write keeps it too.
        expect(
            (scans.update.mock.calls as any[]).filter(
                (c) => c[1]?.units && c[1]?.coverage,
            ),
        ).toEqual(
            expect.arrayContaining([
                expect.arrayContaining([
                    expect.objectContaining({
                        coverage: expect.objectContaining({
                            inheritedExaminedByClass: inherited,
                        }),
                    }),
                ]),
            ]),
        );
    });

    it("drops a stale plan's inherited coverage with its areas", async () => {
        const { processor, scans } = setup(
            { result: finishedResult() },
            scanRecord({
                planCommitSha: 'old-sha',
                units: [{ id: 'u1' }] as any,
                coverage: {
                    examinedFiles: [],
                    examinedByClass: [],
                    inheritedExaminedByClass: [
                        {
                            vulnerabilityClass: 'authz',
                            filePaths: ['src/a.ts'],
                        },
                    ],
                    unitsTotal: 1,
                    unitsDone: 0,
                    unitsFailed: 0,
                    unitsSkippedByBudget: 0,
                    languages: [],
                },
            }),
        );

        await processor.process('job-1');

        expect(lastUpdate(scans).coverage.inheritedExaminedByClass).toEqual([]);
    });

    it('records each area alone, with live counts, without reading the scan back', async () => {
        const { processor, scans } = setup({
            unitEvents: [
                [{ unitId: 'u1', state: 'done', findings: 0 }, []],
                [{ unitId: 'u2', state: 'failed', findings: 0 }, []],
                [{ unitId: 'u3', state: 'done', findings: 0 }, []],
                // An area recorded again counts once, in its last state.
                [{ unitId: 'u2', state: 'done', findings: 0 }, []],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        // Read once to start the job; never once per area.
        expect(scans.findById).toHaveBeenCalledTimes(1);
        const writes = scans.recordUnit.mock.calls as any[];
        expect(writes.map((call) => call[1].unitId)).toEqual([
            'u1',
            'u2',
            'u3',
            'u2',
        ]);
        expect(writes[2][2].coverage).toEqual(
            expect.objectContaining({ unitsDone: 2, unitsFailed: 1 }),
        );
        expect(writes[3][2].coverage).toEqual(
            expect.objectContaining({ unitsDone: 3, unitsFailed: 0 }),
        );
        expect(writes[2][2]).not.toHaveProperty('progress');
    });

    it('fails the scan, resolving nothing, when a finding cannot be stored', async () => {
        const { processor, scans, issuesService } = setup({
            unitEvents: [
                [{ unitId: 'u1', state: 'done', findings: 1 }, [finding]],
            ],
            result: finishedResult(),
        });
        issuesService.upsertScanFinding.mockRejectedValue(
            new Error('mongo down'),
        );

        await processor.process('job-1');

        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
        // The unit is not recorded as done, so running the scan again retries it.
        expect(scans.recordUnit).not.toHaveBeenCalled();
        expect(lastUpdate(scans).status).toBe(SecurityScanStatus.FAILED);
    });

    it('fails, without running, a scan whose organization no longer has a model of its own', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        (resolveReviewAgentModel as jest.Mock).mockResolvedValueOnce({
            byokConfig: undefined,
            main: { role: 'main', modelName: 'managed:default' },
        });
        (SecurityScanEngine as unknown as jest.Mock).mockClear();

        await processor.process('job-1');

        expect(SecurityScanEngine).not.toHaveBeenCalled();
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: SCAN_NEEDS_BYOK_MESSAGE,
            }),
        );
    });

    it('fails, instead of completing, a scan whose every area failed', async () => {
        const { processor, scans, issuesService } = setup({
            result: finishedResult({
                progress: [
                    {
                        unitId: 'u1',
                        state: 'failed',
                        findings: 0,
                        error: 'every lens failed',
                    },
                ],
                findings: [],
                examinedFiles: [],
                examinedByClass: [],
            }),
        });

        await processor.process('job-1');

        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: SCAN_NO_AREA_EXAMINED_MESSAGE,
            }),
        );
    });

    it('fails a carried-on scan whose own units all failed: what it inherits was not read by it', async () => {
        const { processor, scans, issuesService } = setup(
            {
                result: finishedResult({
                    progress: [
                        { unitId: 'u0', state: 'done', findings: 0 },
                        {
                            unitId: 'u1',
                            state: 'failed',
                            findings: 0,
                            error: 'every lens failed',
                        },
                    ],
                    findings: [],
                    examinedFiles: [],
                    examinedByClass: [],
                }),
            },
            scanRecord({
                progress: [{ unitId: 'u0', state: 'done', findings: 0 }],
                coverage: {
                    examinedFiles: [],
                    examinedByClass: [],
                    inheritedExaminedByClass: [
                        {
                            vulnerabilityClass: 'authz',
                            filePaths: ['src/done.ts'],
                        },
                    ],
                    unitsTotal: 2,
                    unitsDone: 1,
                    unitsFailed: 0,
                    unitsSkippedByBudget: 0,
                    languages: ['typescript'],
                },
            } as any),
        );

        await processor.process('job-1');

        // Failed, it is carried on again by the next start; nothing is resolved.
        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: SCAN_NO_AREA_EXAMINED_MESSAGE,
            }),
        );
    });

    it('completes, resolving in the classes it read, a scan whose only unit failed in other lenses', async () => {
        const examinedByClass = [
            { vulnerabilityClass: 'authz', filePaths: ['src/server.js'] },
            { vulnerabilityClass: 'injection', filePaths: ['src/server.js'] },
        ];
        const { processor, scans, issuesService } = setup({
            result: finishedResult({
                progress: [
                    {
                        unitId: 'u1',
                        state: 'failed',
                        findings: 0,
                        examinedByClass,
                        error: 'not read to the end: resource_exhaustion',
                    },
                ],
                findings: [],
                examinedFiles: ['src/server.js'],
                examinedByClass,
            }),
        });

        await processor.process('job-1');

        expect(issuesService.resolveUnseenScanFindings).toHaveBeenCalledWith(
            expect.objectContaining({ examined: examinedByClass }),
        );
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.COMPLETED,
                coverage: expect.objectContaining({
                    unitsDone: 0,
                    unitsFailed: 1,
                }),
            }),
        );
    });

    it('fails, with what the provider said, a scan the provider stopped, and queues no continuation', async () => {
        const examinedByClass = [
            { vulnerabilityClass: 'authz', filePaths: ['src/a.ts'] },
        ];
        const { processor, scans, issuesService, jobQueue } = setup({
            result: {
                ...finishedResult({
                    progress: [
                        {
                            unitId: 'u1',
                            state: 'done',
                            findings: 0,
                            examinedByClass,
                        },
                        {
                            unitId: 'u2',
                            state: 'failed',
                            findings: 0,
                            error: 'every lens failed',
                        },
                        { unitId: 'u3', state: 'pending', findings: 0 },
                    ],
                    findings: [],
                    examinedFiles: ['src/a.ts'],
                    examinedByClass,
                }),
                finished: false,
                stoppedByProvider: {
                    category: 'RATE_LIMIT',
                    status: 429,
                    resetsAt: '2026-12-07T04:44:11Z',
                },
            },
        });

        await processor.process('job-1');

        expect(jobQueue.enqueue).not.toHaveBeenCalled();
        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
        const updates = scans.update.mock.calls.map((c: any[]) => c[1]);
        // What was read is kept before the scan fails.
        expect(updates).toContainEqual(
            expect.objectContaining({
                progress: expect.arrayContaining([
                    expect.objectContaining({ unitId: 'u1', state: 'done' }),
                ]),
            }),
        );
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: 'The model provider is refusing requests for this key (rate or usage limit). (HTTP 429, limit resets at 2026-12-07T04:44:11Z) The scan stopped instead of spending the budget on areas it could not read. Findings so far are kept; run it again once the provider answers.',
            }),
        );
    });

    it('fails, instead of completing, a scan most of whose areas read nothing', async () => {
        const examinedByClass = [
            { vulnerabilityClass: 'authz', filePaths: ['src/a.ts'] },
        ];
        const dead = (id: string) => ({
            unitId: id,
            state: 'failed',
            findings: 0,
            error: 'every lens failed',
        });
        const { processor, scans, issuesService } = setup({
            result: finishedResult({
                progress: [
                    {
                        unitId: 'u1',
                        state: 'done',
                        findings: 0,
                        examinedByClass,
                    },
                    dead('u2'),
                    dead('u3'),
                ],
                findings: [],
                examinedFiles: ['src/a.ts'],
                examinedByClass,
            }),
        });

        await processor.process('job-1');

        expect(issuesService.resolveUnseenScanFindings).not.toHaveBeenCalled();
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: SCAN_MOSTLY_FAILED_MESSAGE,
            }),
        );
        const updates = scans.update.mock.calls.map((c: any[]) => c[1]);
        expect(updates).toContainEqual(
            expect.objectContaining({
                coverage: expect.objectContaining({
                    unitsDone: 1,
                    unitsFailed: 2,
                }),
            }),
        );
    });

    it('records a failure on the scan, without the internal error', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async () => {
                throw new Error(
                    'clone of https://x-access-token:ghs_abc@github.com/acme/shop failed',
                );
            }),
        }));

        await processor.process('job-1');

        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: expect.stringMatching(/internal error/),
            }),
        );
        expect(lastUpdate(scans).error).not.toMatch(/github|ghs_/);
    });

    it('fails a USD-capped scan whose model has lost its price, instead of running it uncapped', async () => {
        const { processor, scans, pricingResolver } = setup({
            result: finishedResult(),
        });
        pricingResolver.resolve.mockResolvedValue({ priced: false } as any);
        (SecurityScanEngine as unknown as jest.Mock).mockClear();

        await processor.process('job-1');

        expect(SecurityScanEngine).not.toHaveBeenCalled();
        expect(lastUpdate(scans)).toEqual(
            expect.objectContaining({
                status: SecurityScanStatus.FAILED,
                error: expect.stringMatching(/no known price/),
            }),
        );
    });
});

it('stores no credential the model copied into the test or the assumption', async () => {
    const key = 'ghp_' + 'a1B2c3D4e5F6'.repeat(3);
    const { processor, issuesService, scans } = setup({
        unitEvents: [
            [
                { unitId: 'u1', state: 'done', findings: 1 },
                [
                    {
                        ...finding,
                        description: 'It returns ' + key,
                        assumption: 'The key ' + key + ' is live.',
                        foothold: 'Whoever holds ' + key,
                        reproduction: {
                            path: 'a.spec.ts',
                            content: "const token = '" + key + "';",
                            command: 'TOKEN=' + key + ' npm test',
                            executed: false,
                        },
                    },
                ],
            ],
        ],
        result: finishedResult(),
    });

    await processor.process('job-1');

    expect(issuesService.upsertScanFinding).toHaveBeenCalledTimes(1);
    const saved = JSON.stringify(issuesService.upsertScanFinding.mock.calls);
    expect(saved).toContain('npm test');
    expect(saved).toContain('Whoever holds');
    expect(saved).not.toContain(key);
    // Nor does the scan's own record of what it found.
    const recorded = JSON.stringify(scans.recordUnit.mock.calls);
    expect(recorded).toContain('It returns');
    expect(recorded).toContain('Whoever holds');
    expect(recorded).not.toContain(key);
});

describe('buildIssueDescription', () => {
    it('keeps the explanation, the fix and where it was found, not the evidence', () => {
        const text = buildIssueDescription(
            {
                ...(finding as any),
                suggestedFix: 'Scope the query by the caller.',
                reproduction: {
                    path: 'a.spec.ts',
                    content: 'test()',
                    command: 'x',
                    executed: false,
                },
            },
            'abcdef1234567890',
        );
        expect(text).toContain('The id from the path loads any order.');
        expect(text).toContain('**Fix**\nScope the query by the caller.');
        expect(text).toContain('CWE-639 · found at abcdef123456');
        expect(text).not.toContain('Attack path');
        expect(text).not.toContain('test()');
    });
});

describe('scanErrorMessage', () => {
    it('keeps a message written for the user', () => {
        expect(scanErrorMessage(new ScanFailure('Set a spend limit.'))).toBe(
            'Set a spend limit.',
        );
    });

    it("quotes the model provider's answer, redacted", () => {
        const error = Object.assign(new Error('Bad request'), {
            responseBody: JSON.stringify({
                error: {
                    message:
                        'Invalid key sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
                },
            }),
        });
        expect(scanErrorMessage(error)).toBe(
            'The model provider refused a request: Invalid key [redacted]',
        );
    });

    it('hides any other error', () => {
        expect(
            scanErrorMessage(new Error('E11000 duplicate key one_active_scan')),
        ).toBe(
            'The scan stopped on an internal error. Its findings so far are kept; run it again, and contact support if it keeps failing.',
        );
    });
});

describe('durable unit accounting', () => {
    it('stores examined areas with a finished unit before a worker can die', async () => {
        const examined = [
            { vulnerabilityClass: 'authz', filePaths: ['src/a.ts'] },
        ];
        const { processor, scans } = setup({
            unitEvents: [
                [
                    {
                        unitId: 'u1',
                        state: 'done',
                        findings: 0,
                        examinedByClass: examined,
                    },
                    [],
                ],
            ],
            result: finishedResult(),
        });
        await processor.process('job-1');
        const changes = (scans.recordUnit.mock.calls[0] as any)[2];
        expect(changes.coverage.examinedByClass).toEqual(examined);
        expect(changes.coverage.examinedFiles).toContain('src/a.ts');
    });
    it('recovers coverage from a unit recorded before a redelivery', async () => {
        const examined = [
            { vulnerabilityClass: 'authz', filePaths: ['src/already-read.ts'] },
        ];
        const { processor, issuesService } = setup(
            {
                result: finishedResult({
                    examinedByClass: [],
                    examinedFiles: [],
                }),
            },
            scanRecord({
                progress: [
                    {
                        unitId: 'u1',
                        state: 'done',
                        findings: 0,
                        examinedByClass: examined,
                    },
                ],
            }),
        );
        await processor.process('job-1');
        expect(issuesService.resolveUnseenScanFindings).toHaveBeenCalledWith(
            expect.objectContaining({ examined }),
        );
    });
    it('stores settled-but-unrecorded usage in final spend', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        (SecurityScanEngine as any).mockImplementation(() => ({
            run: async ({ meter }: any) => {
                const admission = await meter.admit({
                    inputTokens: 200_000,
                    inputTokensUpperBound: 200_000,
                    maxOutputTokens: 8_000,
                });
                admission.settle({
                    usage: { inputTokens: 200_000, outputTokens: 8_000 },
                });
                return finishedResult();
            },
        }));
        await processor.process('job-1');
        expect(lastUpdate(scans).spend.inputTokens).toBe(200_000);
        expect(lastUpdate(scans).spend.outputTokens).toBe(8_000);
    });
});

describe('SecurityScanJobProcessor: one issue per root cause', () => {
    afterEach(() => jest.restoreAllMocks());

    it('records a finding folded into another issue on that issue, never as an issue of its own', async () => {
        const { processor, issuesService, scans } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [
                        {
                            ...finding,
                            filePath: 'src/orders.routes.ts',
                            occurrenceOf: 'fp-holder',
                        },
                    ],
                ],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        expect(issuesService.upsertScanFinding).not.toHaveBeenCalled();
        expect(issuesService.addScanFindingOccurrence).toHaveBeenCalledWith(
            expect.objectContaining({
                holderFingerprint: 'fp-holder',
                scanId: 'scan-1',
                occurrence: expect.objectContaining({
                    filePath: 'src/orders.routes.ts',
                    fingerprint: expect.any(String),
                }),
            }),
        );
        const occurrence = (
            issuesService.addScanFindingOccurrence.mock.calls[0] as any
        )[0].occurrence;
        expect(occurrence.fingerprint).not.toBe('fp-holder');
        // A resumed scan sights the holder through it.
        const [, , , reported] = scans.recordUnit.mock.calls[0] as unknown as [
            unknown,
            unknown,
            unknown,
            any[],
        ];
        expect(reported.map((r) => r.fingerprint)).toEqual(['fp-holder']);
        expect(lastUpdate(scans).outcome.created).toBe(0);
    });

    it("gives every place of one issue the issue's severity and keeps the place's own", async () => {
        const { processor, scans } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 2 },
                    [
                        {
                            ...finding,
                            filePath: 'src/a.go',
                            startLine: 465,
                            severity: 'medium',
                            occurrenceOf: 'fp-holder',
                        },
                        {
                            ...finding,
                            filePath: 'src/b.go',
                            startLine: 62,
                            severity: 'high',
                            occurrenceOf: 'fp-holder',
                        },
                    ],
                ],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        const [, , , reported] = scans.recordUnit.mock.calls[0] as unknown as [
            unknown,
            unknown,
            unknown,
            any[],
        ];
        expect(reported.map((r) => r.severity)).toEqual(['high', 'high']);
        expect(reported[0].ownSeverity).toBe('medium');
        expect(reported[1].ownSeverity).toBeUndefined();
    });

    it('records the areas the scan did not read to the end', async () => {
        const { processor, scans } = setup({
            unitEvents: [],
            result: finishedResult({
                units: [
                    {
                        id: 'u1',
                        file: 'src/a.ts',
                        classes: ['authz'],
                        priority: 1,
                    },
                ],
                progress: [{ unitId: 'u1', state: 'failed', findings: 0 }],
                findings: [],
            }),
        });

        await processor.process('job-1');

        const final = scans.update.mock.calls
            .map((c: unknown[]) => c[1] as any)
            .filter((c: any) => c?.coverage?.unitsTotal !== undefined)
            .at(-1);
        expect(final?.coverage).toEqual(
            expect.objectContaining({
                notExamined: [
                    { file: 'src/a.ts', classes: ['authz'], state: 'failed' },
                ],
                notExaminedTotal: 1,
            }),
        );
    });

    it('keeps what the independent check refuted, and why', async () => {
        const { processor, scans } = setup({
            unitEvents: [],
            result: finishedResult({
                findings: [],
                refuted: [
                    {
                        finding,
                        rationale: 'guarded by requireAdmin at app.ts:4',
                    },
                ],
            }),
        });

        await processor.process('job-1');

        const final = scans.update.mock.calls
            .map((c: unknown[]) => c[1] as any)
            .filter((c: any) => c?.refutedFindings)
            .at(-1);
        expect(final?.refutedFindings).toEqual([
            expect.objectContaining({
                filePath: finding.filePath,
                rationale: 'guarded by requireAdmin at app.ts:4',
            }),
        ]);
    });

    it('adds the refuted findings of a slice to those an earlier slice kept', async () => {
        const earlier = {
            title: 'Earlier',
            filePath: 'src/a.ts',
            startLine: 3,
            vulnerabilityClass: 'ssrf',
            rationale: 'fixed host',
        };
        const { processor, scans } = setup(
            {
                unitEvents: [],
                result: finishedResult({
                    findings: [],
                    refuted: [{ finding, rationale: 'admin only' }],
                }),
            },
            scanRecord({ refutedFindings: [earlier] }) as any,
        );

        await processor.process('job-1');

        const final = scans.update.mock.calls
            .map((c: unknown[]) => c[1] as any)
            .filter((c: any) => c?.refutedFindings)
            .at(-1);
        expect(final?.refutedFindings).toEqual([
            earlier,
            expect.objectContaining({ rationale: 'admin only' }),
        ]);
    });

    it('stores whether the independent check judged the finding', async () => {
        const { processor, issuesService } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [{ ...finding, verified: false }],
                ],
            ],
            result: finishedResult(),
        });

        await processor.process('job-1');

        const [stored] = issuesService.upsertScanFinding.mock.calls[0] as any;
        expect(stored.evidence.verified).toBe(false);
    });

    it('stores the finding as its own issue when the issue it was folded into is gone', async () => {
        const { processor, issuesService } = setup({
            unitEvents: [
                [
                    { unitId: 'u1', state: 'done', findings: 1 },
                    [{ ...finding, occurrenceOf: 'fp-gone' }],
                ],
            ],
            result: finishedResult(),
        });
        issuesService.addScanFindingOccurrence.mockResolvedValueOnce(null);

        await processor.process('job-1');

        // Under its own identity, not the gone issue's.
        const [stored] = issuesService.upsertScanFinding.mock.calls[0] as any;
        expect(stored.fingerprint).toBe(
            ownFingerprintOf(scanRecord() as any, finding as any),
        );
        expect(stored.fingerprint).not.toBe('fp-gone');
    });

    it('folds open issues that share a root cause at the end of the scan, and records what it compared', async () => {
        const { processor, issuesService, scans } = setup({
            unitEvents: [],
            result: finishedResult({ findings: [] }),
        });
        const open = [
            {
                ...finding,
                fingerprint: 'fp-auth',
                severity: 'critical',
                cwe: 'CWE-862',
            },
            {
                ...finding,
                fingerprint: 'fp-dos',
                severity: 'high',
                cwe: 'CWE-400',
                startLine: 30,
                endLine: 31,
            },
        ];
        // The engine's own read happens first; the sweep reads them again.
        issuesService.findOpenScanFindings.mockResolvedValue(open as any);
        const run = jest.spyOn(LLM, 'run').mockResolvedValue({
            sameAs: 'c1',
            reason: 'the DoS is the missing auth',
        } as any);

        await processor.process('job-1');

        expect(run).toHaveBeenCalledWith(
            expect.objectContaining({ runName: 'security-scan-root-cause' }),
        );
        expect(issuesService.foldScanIssueInto).toHaveBeenCalledWith(
            expect.objectContaining({ fingerprint: 'fp-dos', into: 'fp-auth' }),
        );
        expect(issuesService.markScanIssuesConsolidated).toHaveBeenCalledWith(
            expect.objectContaining({
                fingerprints: expect.arrayContaining(['fp-auth', 'fp-dos']),
            }),
        );
        expect(lastUpdate(scans).outcome.consolidated).toBe(1);
        expect(lastUpdate(scans).status).toBe(SecurityScanStatus.COMPLETED);
    });

    it('leaves a duplicate whose fold did not land to be compared again', async () => {
        const { processor, issuesService } = setup({
            unitEvents: [],
            result: finishedResult({ findings: [] }),
        });
        issuesService.findOpenScanFindings.mockResolvedValue([
            {
                ...finding,
                fingerprint: 'fp-auth',
                severity: 'critical',
                cwe: 'CWE-862',
            },
            {
                ...finding,
                fingerprint: 'fp-dos',
                severity: 'high',
                cwe: 'CWE-400',
                startLine: 30,
                endLine: 31,
            },
        ] as any);
        jest.spyOn(LLM, 'run').mockResolvedValue({
            sameAs: 'c1',
            reason: 'the DoS is the missing auth',
        } as any);
        // The holder changed between the read and the write.
        issuesService.foldScanIssueInto.mockResolvedValueOnce(false);

        await processor.process('job-1');

        expect(issuesService.foldScanIssueInto.mock.calls).toEqual([
            [
                {
                    organizationId: 'org-1',
                    repositoryPlatform: scanRecord().repository.platform,
                    repositoryHost: scanRecord().repository.host ?? '',
                    repositoryId: 'repo-1',
                    fingerprint: 'fp-dos',
                    into: 'fp-auth',
                },
            ],
        ]);
        const [{ fingerprints }] = issuesService.markScanIssuesConsolidated.mock
            .calls[0] as any;
        expect(fingerprints).toEqual(['fp-auth']);
    });

    it('compares nothing again that has not changed since it was last compared', async () => {
        const { processor, issuesService } = setup({
            unitEvents: [],
            result: finishedResult({ findings: [] }),
        });
        issuesService.findOpenScanFindings.mockResolvedValue([
            {
                ...finding,
                fingerprint: 'a',
                consolidatedAt: '2026-11-24T10:00:00Z',
                lastSeenAt: '2026-11-24T09:00:00Z',
            },
            {
                ...finding,
                fingerprint: 'b',
                consolidatedAt: '2026-11-24T10:00:00Z',
                lastSeenAt: '2026-11-24T09:00:00Z',
            },
        ] as any);
        const run = jest.spyOn(LLM, 'run');

        await processor.process('job-1');

        expect(run).not.toHaveBeenCalled();
        expect(issuesService.foldScanIssueInto).not.toHaveBeenCalled();
    });

    it('finishes the scan when folding fails', async () => {
        const { processor, issuesService, scans } = setup({
            unitEvents: [],
            result: finishedResult({ findings: [] }),
        });
        issuesService.findOpenScanFindings.mockResolvedValue([
            { ...finding, fingerprint: 'a' },
            { ...finding, fingerprint: 'b' },
        ] as any);
        issuesService.foldScanIssueInto.mockRejectedValue(
            new Error('mongo down'),
        );
        jest.spyOn(LLM, 'run').mockResolvedValue({
            sameAs: 'c1',
            reason: '',
        } as any);

        await processor.process('job-1');

        expect(lastUpdate(scans).status).toBe(SecurityScanStatus.COMPLETED);
    });
});

describe('SecurityScanJobProcessor: incremental scans', () => {
    const entry = {
        filePath: 'src/orders.controller.ts',
        vulnerabilityClass: 'authz',
        blob: 'b1',
        evidence: [],
    };

    it('hands the engine what earlier scans concluded, and records what this one concludes', async () => {
        const { processor, scans } = setup(
            {
                unitEvents: [
                    [
                        { unitId: 'u1', state: 'done', findings: 0 },
                        [],
                        [],
                        [entry],
                    ],
                ],
                result: finishedResult({ findings: [], unchangedFiles: 12 }),
            },
            scanRecord({ mode: 'incremental' }) as any,
        );
        scans.findCoverage.mockResolvedValue([{ ...entry, blob: 'b0' }]);

        await processor.process('job-1');

        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        const params = engine.run.mock.calls[0][0];
        expect(params.mode).toBe('incremental');
        expect(params.coverage).toEqual([{ ...entry, blob: 'b0' }]);
        expect(scans.findCoverage).toHaveBeenCalledWith('org-1', {
            platform: 'GITHUB',
            host: 'github.com',
            id: 'repo-1',
        });
        expect(scans.recordCoverage).toHaveBeenCalledWith(
            'org-1',
            expect.objectContaining({ id: 'repo-1' }),
            [
                expect.objectContaining({
                    ...entry,
                    scanId: 'scan-1',
                    commitSha: 'abc123',
                    modelName: 'openai_compatible:deepseek-v4-flash',
                }),
            ],
        );
        expect(lastUpdate(scans).coverage.unchangedFiles).toBe(12);
    });

    it('reads no earlier conclusion in a full scan', async () => {
        const { processor, scans } = setup({
            unitEvents: [],
            result: finishedResult({ findings: [] }),
        });

        await processor.process('job-1');

        const engine = (
            SecurityScanEngine as unknown as jest.Mock
        ).mock.results.at(-1)!.value;
        expect(engine.run.mock.calls[0][0].mode).toBe('full');
        expect(scans.findCoverage).not.toHaveBeenCalled();
    });

    it('runs the scan on the model picked for it', async () => {
        const { processor } = setup(
            { unitEvents: [], result: finishedResult({ findings: [] }) },
            scanRecord({ modelId: 'model-42' }) as any,
        );

        await processor.process('job-1');

        expect(resolveReviewAgentModel).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.anything(),
            'securityScan',
            'model-42',
        );
    });
});

describe('the reserve for folding duplicates at the end of a scan', () => {
    afterEach(() => jest.restoreAllMocks());

    it('keeps 5% of the limit, between $0.05 and $0.50, and nothing without a limit', () => {
        expect(withFoldingReserve({ maxUsd: 2 })).toEqual({ maxUsd: 1.9 });
        expect(withFoldingReserve({ maxUsd: 0.5 })).toEqual({ maxUsd: 0.45 });
        expect(withFoldingReserve({ maxUsd: 50 })).toEqual({ maxUsd: 49.5 });
        expect(withFoldingReserve({ maxTokens: 2_000_000 })).toEqual({
            maxTokens: 1_900_000,
        });
        expect(withFoldingReserve({})).toEqual({});
        // A small limit keeps at least half for the lenses.
        expect(withFoldingReserve({ maxUsd: 0.05 })).toEqual({ maxUsd: 0.025 });
        expect(withFoldingReserve({ maxTokens: 50_000 })).toEqual({
            maxTokens: 25_000,
        });
    });

    it('folds duplicates even when the lenses stopped at the limit', async () => {
        const { processor, issuesService, scans } = setup(
            {
                unitEvents: [],
                result: finishedResult({
                    findings: [],
                    stoppedByBudget: true,
                    finished: false,
                }),
            },
            scanRecord({ budget: { maxUsd: 2 } }) as any,
        );
        issuesService.findOpenScanFindings.mockResolvedValue([
            {
                ...finding,
                fingerprint: 'fp-auth',
                severity: 'critical',
                cwe: 'CWE-862',
            },
            {
                ...finding,
                fingerprint: 'fp-dos',
                severity: 'high',
                cwe: 'CWE-400',
                startLine: 30,
                endLine: 31,
            },
        ] as any);
        jest.spyOn(LLM, 'run').mockResolvedValue({
            sameAs: 'c1',
            reason: 'same',
        } as any);

        await processor.process('job-1');

        expect(issuesService.foldScanIssueInto).toHaveBeenCalled();
        expect(lastUpdate(scans).status).toBe(
            SecurityScanStatus.STOPPED_BY_BUDGET,
        );
        expect(lastUpdate(scans).outcome.consolidated).toBe(1);
    });
});

it('keeps the base results if the optional summary fails and excludes raw descriptions', async () => {
    const { processor, scans } = setup(
        { result: finishedResult() },
        scanRecord({
            customInstructions: 'Summarize',
            reported: [{ ...finding, description: 'Private description' }],
        }),
    );
    const run = jest
        .spyOn(LLM, 'run')
        .mockRejectedValue(new Error('model unavailable'));
    try {
        await processor.process('job-1');
        expect(lastUpdate(scans)).toMatchObject({
            status: SecurityScanStatus.COMPLETED,
            instructionReview: { skipped: 'unavailable' },
        });
        const call = run.mock.calls.find(
            ([req]) => req.runName === 'deep-scan.instruction-review',
        );
        expect(call?.[0].user).toContain(finding.title);
        expect(call?.[0].user).not.toContain('Private description');
    } finally {
        run.mockRestore();
    }
});

it('has the packages looked up when the scan stopped at its spending limit', async () => {
    const { processor } = setup(
        { result: finishedResult({ stoppedByBudget: true }) },
        scanRecord({ analyses: ['code', 'supply'] }),
    );
    const updateOne = jest.fn(() => ({ exec: async () => ({}) }));
    Object.assign(processor, {
        advisoryMonitors: { updateOne, exists: async () => null },
    });
    await processor.process('job-1');
    expect(updateOne).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ $set: { nextCheck: new Date(0) } }),
    );
});

it('avoids custom report calls after a budget stop', async () => {
    const { processor, scans } = setup(
        { result: finishedResult({ stoppedByBudget: true }) },
        scanRecord({ customInstructions: 'Summarize' }),
    );
    const run = jest
        .spyOn(LLM, 'run')
        .mockRejectedValue(new Error('Unexpected request'));
    try {
        await processor.process('job-1');
        expect(lastUpdate(scans).status).toBe(
            SecurityScanStatus.STOPPED_BY_BUDGET,
        );
        expect(run).not.toHaveBeenCalled();
    } finally {
        run.mockRestore();
    }
});

it('keeps the provider failure visible when a retry cannot fit in the budget', async () => {
    const { processor, scans } = setup(
        {},
        scanRecord({
            analyses: ['supply'],
            contextProfile: 'repository',
            requestedBy: { userId: 'owner' },
            budget: { maxTokens: 10000 },
        }),
    );
    (scans as any).raiseCommittedSpend = jest.fn(async () => undefined);
    const run = jest.spyOn(LLM, 'run').mockImplementation(async () => {
        const request = () =>
            admitRequest(() => ({ inputTokens: 1000, maxOutputTokens: 5000 }));
        const first = await request();
        first.onProviderFailure?.();
        first.settle({});
        await request();
        throw Error('unexpected retry');
    });
    try {
        await processor.process('job-1');
        expect(lastUpdate(scans)).toMatchObject({
            status: SecurityScanStatus.FAILED,
            error: expect.stringContaining('provider was unavailable'),
            spend: { requests: 1 },
        });
    } finally {
        run.mockRestore();
    }
});

it('promotes a late finding across batches, ignoring raw descriptions and preserving ties', () => {
    const previous = Array.from({ length: 20 }, (_, i) => ({
        ...finding,
        title: 'Order ' + i,
        description: 'Fila lilás',
    }));
    const late = { ...finding, title: 'Fila lilás sem métricas' };
    const sample = reportSample('FILA LILAS', [
        ...reportSample('FILA LILAS', previous),
        late,
    ]);
    expect(sample).toEqual([late, ...previous.slice(0, 7)]);
});

describe('SecurityScanJobProcessor forecast and lens trace', () => {
    const forecast = {
        plan: 2,
        hitBearing: 2,
        lensRuns: 12,
        hitBearingLensRuns: 12,
        lensCounts: '66',
        usdPerLensRun: { low: 0.04, high: 0.06 },
        basis: 'default',
    };
    const trace = (authz: number) => ({
        maxSteps: 30,
        stepsByClass: {
            authz: Object.assign(new Array(32).fill(0), { 8: authz }),
        },
        reported: [],
    });
    const units = [
        { id: 'u1', classes: ['authz', 'injection', 'ssrf'] },
        { id: 'u2', classes: ['authz', 'injection', 'ssrf'] },
    ];

    it('stores the forecast with what the scan did, and the lens trace', async () => {
        const { processor, scans } = setup({
            result: finishedResult({
                units,
                progress: [
                    { unitId: 'u1', state: 'done', findings: 0 },
                    {
                        unitId: 'u2',
                        state: 'skipped_budget',
                        findings: 0,
                        lensesRun: ['authz'],
                    },
                ],
                stoppedByBudget: true,
                finished: false,
                forecast,
                lensTrace: trace(2),
            }),
        });

        await processor.process('job-1');

        const coverage = lastUpdate(scans).coverage;
        expect(coverage.forecast).toEqual({
            ...forecast,
            // Three lenses of the done unit and the one the other ran.
            actual: { lensRuns: 4, usd: expect.any(Number) },
        });
        expect(coverage.lensTrace.stepsByClass.authz[8]).toBe(2);
    });

    it('keeps the plan forecast on a continuation and adds its lens trace to the earlier one', async () => {
        const { processor, scans } = setup(
            {
                result: finishedResult({
                    units,
                    progress: units.map((u) => ({
                        unitId: u.id,
                        state: 'done',
                        findings: 0,
                    })),
                    lensTrace: trace(1),
                }),
            },
            scanRecord({
                commitSha: 'abc123',
                units: units as any,
                coverage: {
                    examinedFiles: [],
                    unitsTotal: 2,
                    unitsDone: 0,
                    unitsFailed: 0,
                    unitsSkippedByBudget: 0,
                    languages: ['typescript'],
                    forecast: forecast as any,
                    lensTrace: trace(3) as any,
                },
            }),
        );

        await processor.process('job-1');

        const coverage = lastUpdate(scans).coverage;
        expect(coverage.forecast.plan).toBe(2);
        expect(coverage.forecast.actual.lensRuns).toBe(6);
        expect(coverage.lensTrace.stepsByClass.authz[8]).toBe(4);
    });

    it('counts only the lens runs of this scan as what it did, not those a carried-on plan arrived with', async () => {
        const { processor, scans } = setup(
            {
                result: finishedResult({
                    units,
                    progress: units.map((u) => ({
                        unitId: u.id,
                        state: 'done',
                        findings: 0,
                    })),
                    forecast: { ...forecast, inheritedLensRuns: 3 },
                }),
            },
            scanRecord({
                commitSha: 'abc123',
                units: units as any,
                coverage: {
                    examinedFiles: [],
                    unitsTotal: 2,
                    unitsDone: 1,
                    unitsFailed: 0,
                    unitsSkippedByBudget: 0,
                    languages: ['typescript'],
                    forecast: { ...forecast, inheritedLensRuns: 3 } as any,
                },
            }),
        );

        await processor.process('job-1');

        // Both units are done (6 lens runs); the first one's 3 came with the plan.
        expect(lastUpdate(scans).coverage.forecast.actual.lensRuns).toBe(3);
    });

    it('gives the engine the median cost per lens run of the repository last scans, on the same model', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        const earlier = (
            lensRuns: number,
            usd: number,
            investigated?: true,
        ) => ({
            uuid: `old-${lensRuns}`,
            modelName: 'openai_compatible:deepseek-v4-flash',
            coverage: { forecast: { actual: { lensRuns, usd, investigated } } },
        });
        (scans as any).findRecent = jest.fn(async () => [
            { uuid: 'scan-1', modelName: 'x', coverage: undefined },
            // One agent per class: its checks cost apart from these.
            earlier(30, 30),
            earlier(50, 2.5, true),
            earlier(40, 2, true),
            earlier(20, 2, true),
        ]);
        const run = jest.fn(async () => finishedResult());
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run,
        }));

        await processor.process('job-1');

        const params = (run.mock.calls[0] as any[])[0];
        expect(params.lensCostBasis.usdPerLensRun).toBeCloseTo(0.05, 6);
        expect(params.investigator).toBe(true);
        expect((scans as any).findRecent).toHaveBeenCalledWith(
            'org-1',
            [{ platform: 'GITHUB', host: 'github.com', id: 'repo-1' }],
            6,
        );
    });

    it('scans without a basis when reading the last scans fails', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        (scans as any).findRecent = jest.fn(async () => {
            throw new Error('mongo down');
        });
        const run = jest.fn(async () => finishedResult());
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run,
        }));

        await processor.process('job-1');

        expect((run.mock.calls[0] as any[])[0].lensCostBasis).toBeUndefined();
    });
});

describe('what a scan sent to the model', () => {
    const readsInEngine =
        (stop = false) =>
        () =>
            (SecurityScanEngine as unknown as jest.Mock).mockImplementation(
                () => ({
                    run: jest.fn(async (params: any) => {
                        params.dataManifest.record('src/a.ts', 120, 'tool');
                        params.dataManifest.refuse('.npmrc');
                        await params.onUnitDone(
                            { unitId: 'u1', state: 'done', findings: 0 },
                            [],
                            [],
                            undefined,
                        );
                        return finishedResult({ stoppedByBudget: stop });
                    }),
                }),
            );

    it('hands the engine a record, and writes it with each unit', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        readsInEngine()();
        await processor.process('job-1');
        const [, , changes] = scans.recordUnit.mock.calls[0] as any;
        expect(changes.dataManifest).toMatchObject({
            paths: [{ path: 'src/a.ts', bytes: 120, reads: 1 }],
            refused: [{ path: '.npmrc', count: 1 }],
            totals: { pathsSent: 1, bytesSent: 120, refusedCount: 1 },
        });
        expect(changes.dataManifest.provider).toEqual(expect.any(String));
    });

    it('never writes a smaller record after a larger one when units finish together', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        const landed: number[] = [];
        let first = true;
        scans.recordUnit.mockImplementation(async (...args: any[]) => {
            // The first write is slow: the second one would overtake it.
            if (first) {
                first = false;
                await new Promise((r) => setTimeout(r, 30));
            }
            landed.push(args[2].dataManifest.totals.bytesSent);
            return true;
        });
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async (params: any) => {
                const done = (unitId: string, bytes: number) => {
                    params.dataManifest.record(
                        `src/${unitId}.ts`,
                        bytes,
                        'tool',
                    );
                    return params.onUnitDone(
                        { unitId, state: 'done', findings: 0 },
                        [],
                        [],
                        undefined,
                    );
                };
                const a = done('a', 100);
                await new Promise((r) => setTimeout(r, 10));
                await Promise.all([a, done('b', 30)]);
                return finishedResult();
            }),
        }));
        await processor.process('job-1');
        expect(landed.length).toBeGreaterThanOrEqual(2);
        expect(landed).toEqual([...landed].sort((x, y) => x - y));
    });

    it('keeps the record when the scan stops at its limit or fails', async () => {
        const stopped = setup({ result: finishedResult() });
        readsInEngine(true)();
        await stopped.processor.process('job-1');
        expect(lastUpdate(stopped.scans).dataManifest.totals.bytesSent).toBe(
            120,
        );
        const failed = setup({ result: finishedResult() });
        (SecurityScanEngine as unknown as jest.Mock).mockImplementation(() => ({
            run: jest.fn(async (params: any) => {
                params.dataManifest.record('src/b.ts', 30, 'tool');
                throw new Error('engine down');
            }),
        }));
        await failed.processor.process('job-1');
        expect(lastUpdate(failed.scans)).toMatchObject({
            status: SecurityScanStatus.FAILED,
            dataManifest: { totals: { bytesSent: 30 } },
        });
    });

    it('carries on the record an earlier job of the scan wrote', async () => {
        const stored = {
            provider: 'api.example.test',
            model: 'm',
            paths: [{ path: 'src/old.ts', bytes: 10, reads: 1, via: ['tool'] }],
            refused: [],
            totals: {
                pathsSent: 1,
                bytesSent: 10,
                refusedCount: 0,
                unattributedBytes: 0,
                promptInputTokens: 0,
            },
        };
        const { processor, scans } = setup(
            { result: finishedResult() },
            scanRecord({ dataManifest: stored } as any),
        );
        readsInEngine()();
        await processor.process('job-1');
        const [, , changes] = scans.recordUnit.mock.calls[0] as any;
        expect(changes.dataManifest.totals).toMatchObject({
            pathsSent: 2,
            bytesSent: 130,
        });
    });

    it('still runs a scan stored before the record existed', async () => {
        const { processor, scans } = setup({ result: finishedResult() });
        await processor.process('job-1');
        expect(lastUpdate(scans).status).toBe(SecurityScanStatus.COMPLETED);
    });
});
