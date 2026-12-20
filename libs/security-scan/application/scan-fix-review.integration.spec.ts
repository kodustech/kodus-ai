import mongoose from 'mongoose';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { PlatformType } from '@libs/core/domain/enums';
import { LLM } from '@libs/llm/llm';
import { IssuesSchema } from '@libs/issues/infrastructure/adapters/repositories/schemas/issues.model';
import { SavePullRequestUseCase } from '@libs/platformData/application/use-cases/pullRequests/save.use-case';
import { ScanFixJobSchema } from '@libs/platformData/infrastructure/adapters/repositories/schemas/scan-fix-job.model';
import { SecurityScanSchema } from '../infrastructure/security-scan.model';
import { AdvisoryMonitorSchema } from '../infrastructure/advisory-monitor.model';
import { resolveMongoTestGate } from '../../../test/integration/mongo-test-uri';
import { ScanFixReview } from './scan-fix-review';
import { AdvisoryMonitor } from './advisory-monitor';
import { resolveScanModel } from './scan-model';

jest.mock('./scan-model', () => ({ resolveScanModel: jest.fn() }));
const gate = resolveMongoTestGate('kodus_test', false);
(gate.shouldSkip ? describe.skip : describe)(
    'PR remediation lifecycle with persisted Mongo jobs',
    () => {
        const db = mongoose.createConnection();
        const jobs = db.model('FixJob', ScanFixJobSchema),
            scans = db.model('Scan', SecurityScanSchema),
            issues = db.model('Issue', IssuesSchema),
            watches = db.model('Watch', AdvisoryMonitorSchema);
        const scope = { organizationId: 'org', teamId: 'team' };
        const repository = {
            id: '4242',
            platform: PlatformType.GITHUB,
            name: 'repo-it',
            fullName: 'acme/repo-it',
            defaultBranch: 'main',
            host: 'github.com',
        };
        const sha = 'b'.repeat(40),
            old = 'a'.repeat(40),
            url = 'https://github.com/acme/repo-it/pull/7';
        const added = 'return approvedValue();';
        const files = [
            {
                filename: 'example.ts',
                patch: '@@ -1,2 +1,2 @@\n-return oldValue();\n+' + added,
            },
            { filename: 'package-lock.json' },
        ];
        const git = {
            getDefaultBranchHead: jest.fn(),
            compareCommits: jest.fn(),
            getFilesByPullRequestId: async () => files,
            getCommitsForPullRequestForCodeReview: async () => [],
            getFileContentAtRef: jest.fn(),
        };
        const save = new SavePullRequestUseCase(
            {} as any,
            {
                aggregateAndSaveDataStructure: async () => ({ number: 7 }),
            } as any,
            git as any,
            jobs,
        );
        const access = { scope: jest.fn() },
            start = { repositoryKeyOf: async () => repository },
            enabled = { isEnabledFor: async () => true };
        const service = new ScanFixReview(
            jobs,
            issues,
            scans,
            watches,
            enabled as any,
            start as any,
            access as any,
            git as any,
            {} as any,
            {} as any,
        );
        const emit = jest.fn();
        const monitor = new AdvisoryMonitor(
            watches,
            scans,
            enabled as any,
            access as any,
            start as any,
            { emit } as any,
            git as any,
        );
        const createdAt = new Date('2026-01-01');
        const issue = () =>
            issues.findOne({ organizationId: 'org' }).lean().exec();
        let seq = 0;
        const deliver = async (
            state: 'open' | 'closed' | 'merged',
            branch = 'main',
            time = ++seq,
            prNumber = 7,
            commit = sha,
        ) => {
            const when = new Date(
                createdAt.getTime() + time * 10000,
            ).toISOString();
            const payload = {
                action: state === 'open' ? 'opened' : 'closed',
                repository: {
                    id: 4242,
                    name: 'repo-it',
                    full_name: repository.fullName,
                    html_url: 'https://github.com/acme/repo-it',
                },
                pull_request: {
                    number: prNumber,
                    title: 'example',
                    html_url: url,
                    state: state === 'open' ? 'open' : 'closed',
                    merged: state === 'merged',
                    updated_at: when,
                    merge_commit_sha: commit,
                    base: {
                        ref: branch,
                        repo: { full_name: repository.fullName },
                    },
                    head: {
                        ref: 'topic',
                        repo: { full_name: repository.fullName },
                    },
                    user: { login: 'dev', id: 1 },
                },
            };
            await save.execute({
                organizationAndTeamData: scope,
                payload,
                event: 'pull_request',
                platformType: PlatformType.GITHUB,
            });
            await jobs.updateMany(
                { due: { $exists: true } },
                { $set: { due: new Date(0) } },
            );
            await Promise.all([service.runDue(), service.runDue()]);
        };
        beforeAll(async () => {
            await db.openUri(gate.mongoUri, { dbName: 'kodus_test_pr_fix' });
        });
        afterAll(async () => {
            await db.dropDatabase();
            await db.close();
        });
        beforeEach(async () => {
            await Promise.all([
                jobs.deleteMany({}),
                scans.deleteMany({}),
                issues.deleteMany({}),
                watches.deleteMany({}),
            ]);
            const path = 'package-lock.json';
            const { insertedId } = await scans.collection.insertOne({
                ...scope,
                repository,
                status: 'completed',
                requestedBy: { userId: 'owner' },
                analyses: ['supply', 'code'],
                createdAt,
                applicationReport: {
                    sources: [
                        {
                            repository,
                            packages: [
                                { name: 'fixture', version: '1.0.0', path },
                            ],
                            partial: false,
                        },
                    ],
                },
            });
            await issues.collection.insertOne({
                organizationId: 'org',
                repository,
                status: 'open',
                source: 'security_scan',
                filePath: 'example.ts',
                startLine: 1,
                lastSeenScanId: String(insertedId),
                lastSeenCommitSha: old,
                lastSeenAt: createdAt.toISOString(),
            });
            git.compareCommits.mockReset();
            git.getDefaultBranchHead.mockResolvedValue({ branch: 'main', sha });
            git.getFileContentAtRef.mockImplementation(async ({ ref, path }) =>
                path === 'package-lock.json'
                    ? JSON.stringify({
                          packages: {
                              '': { dependencies: { fixture: '2.0.0' } },
                              'node_modules/fixture': { version: '2.0.0' },
                          },
                      })
                    : ref === old
                      ? 'return oldValue();'
                      : added,
            );
            access.scope.mockResolvedValue([repository]);
            jest.mocked(resolveScanModel).mockResolvedValue({
                model: { slot: {} },
                rates: null,
            } as any);
            jest.spyOn(LLM, 'run').mockResolvedValue({
                result: 'fixed',
                evidence: added,
            } as never);
        });
        afterEach(() => {
            jest.restoreAllMocks();
            jest.clearAllMocks();
        });
        it('links a nearby edit, unlinks on close and verifies exactly once after merge', async () => {
            await deliver('open');
            expect(await issue()).toMatchObject({
                status: 'open',
                candidateFixes: [{ number: 7, url }],
            });
            await deliver('closed');
            expect(await issue()).toMatchObject({
                status: 'open',
                candidateFixes: [],
            });
            expect(LLM.run).not.toHaveBeenCalled();
            await deliver('merged');
            await deliver('merged');
            await deliver('open', 'main', 1);
            expect(await issue()).toMatchObject({
                status: 'resolved',
                verifiedFixes: [{ number: 7, url, sha }],
            });
            expect(LLM.run).toHaveBeenCalledTimes(1);
        });
        it('reopens an exact revert without another AI request', async () => {
            await deliver('merged');
            const revert = 'c'.repeat(40);
            git.getDefaultBranchHead.mockResolvedValue({
                branch: 'main',
                sha: revert,
            });
            git.getFileContentAtRef.mockResolvedValue('return oldValue();');
            await deliver(
                'merged',
                'main',
                (Date.now() - createdAt.getTime()) / 10000 + 10,
                8,
                revert,
            );
            expect(await issue()).toMatchObject({
                status: 'open',
                lastSeenCommitSha: revert,
                verifiedFixes: [{ number: 7 }],
            });
            expect(LLM.run).toHaveBeenCalledTimes(1);
        });
        it('never credits an unchanged package version for a withdrawn bulletin', async () => {
            await issues.deleteMany({});
            await watches.create({
                _id: 'watch',
                ...scope,
                repository,
                userId: 'owner',
                nextCheck: new Date('2100-01-01'),
                checkedAt: createdAt,
                packages: [{ name: 'fixture', version: '2.0.0', ids: ['OLD'] }],
            });
            jest.spyOn(globalThis, 'fetch').mockImplementation(async () =>
                Response.json({ results: [{}] }),
            );
            await deliver('merged');
            await monitor.runDue();
            const status = await watches.findById('watch').lean();
            expect(status?.failed).toBe(false);
            expect(status?.fixes).toBeUndefined();
        });
        it('links all 101 candidates in two pages without calling AI or reading file contents', async () => {
            const current = await issue();
            if (!current) throw Error();
            const { _id, ...copy } = current;
            await issues.collection.insertMany(
                Array.from({ length: 100 }, () => ({ ...copy })),
            );
            await deliver('open');
            expect(
                await issues.countDocuments({ 'candidateFixes.number': 7 }),
            ).toBe(100);
            await jobs.updateMany(
                { due: { $exists: true } },
                { $set: { due: new Date(0) } },
            );
            await service.runDue();
            expect(
                await issues.countDocuments({ 'candidateFixes.number': 7 }),
            ).toBe(101);
            expect(git.getFileContentAtRef).not.toHaveBeenCalled();
            expect(LLM.run).not.toHaveBeenCalled();
        });
        it('finishes remaining candidates in bounded batches and shares reads of the same file', async () => {
            const current = await issue();
            if (!current) throw Error();
            const { _id, ...copy } = current;
            await issues.collection.insertMany(
                Array.from({ length: 6 }, () => ({ ...copy })),
            );
            await deliver('merged');
            expect(
                await issues.countDocuments({ status: IssueStatus.RESOLVED }),
            ).toBe(5);
            expect(git.getFileContentAtRef).toHaveBeenCalledTimes(2);
            expect(access.scope).toHaveBeenCalledTimes(1);
            expect(resolveScanModel).toHaveBeenCalledTimes(1);
            await jobs.updateMany(
                { due: { $exists: true } },
                { $set: { due: new Date(0) } },
            );
            await service.runDue();
            expect(
                await issues.countDocuments({ status: IssueStatus.RESOLVED }),
            ).toBe(7);
            expect(LLM.run).toHaveBeenCalledTimes(7);
            expect(await jobs.countDocuments({ due: { $exists: true } })).toBe(
                0,
            );
        });
        it('handles another merge when the original change is still present', async () => {
            const tip = 'd'.repeat(40);
            git.getDefaultBranchHead.mockResolvedValue({
                branch: 'main',
                sha: tip,
            });
            git.compareCommits.mockResolvedValue({ mergeBase: sha });
            await deliver('merged');
            expect((await issue())?.status).toBe('resolved');
            expect(git.compareCommits).toHaveBeenCalledWith(
                expect.objectContaining({ base: sha, head: tip }),
            );
        });
        it('does not credit a fix that a subsequent merge changed', async () => {
            const tip = 'd'.repeat(40);
            git.getDefaultBranchHead.mockResolvedValue({
                branch: 'main',
                sha: tip,
            });
            git.compareCommits.mockResolvedValue({ mergeBase: sha });
            git.getFileContentAtRef.mockImplementation(async ({ ref }) =>
                ref === sha ? added : 'other',
            );
            await deliver('merged');
            expect((await issue())?.status).toBe('open');
            expect(LLM.run).not.toHaveBeenCalled();
        });
        it('does not close on the wrong branch or a moving head', async () => {
            await deliver('merged', 'release');
            await jobs.deleteMany({});
            git.getDefaultBranchHead.mockResolvedValueOnce({
                branch: 'main',
                sha: old,
            });
            await deliver('merged');
            expect(LLM.run).not.toHaveBeenCalled();
            expect((await issue())?.status).toBe('open');
        });
        it('requires evidence added by the PR, current access and a single location', async () => {
            jest.mocked(LLM.run).mockResolvedValueOnce({
                result: 'fixed',
                evidence: 'invented',
            } as never);
            await deliver('merged');
            expect((await issue())?.status).toBe('open');
            await jobs.deleteMany({});
            access.scope.mockResolvedValueOnce([]);
            await deliver('merged');
            await jobs.deleteMany({});
            await issues.updateMany(
                {},
                { $set: { occurrences: [{ filePath: 'other.ts' }] } },
            );
            await deliver('merged');
            expect(LLM.run).toHaveBeenCalledTimes(1);
            expect((await issue())?.status).toBe('open');
        });
        const withManifest = () =>
            scans.updateOne(
                {},
                {
                    $set: {
                        dataManifest: {
                            provider: 'api.example.test',
                            model: 'm',
                            paths: [],
                            refused: [],
                            totals: {
                                pathsSent: 0,
                                bytesSent: 0,
                                refusedCount: 0,
                                unattributedBytes: 0,
                                promptInputTokens: 0,
                            },
                        },
                    },
                },
            );
        it('records what a fix check sends in the scan data record', async () => {
            await withManifest();
            await deliver('merged');
            const scan: any = await scans.findOne({}).lean();
            expect(scan.dataManifest.later).toEqual([
                expect.objectContaining({
                    kind: 'fix-check',
                    path: 'example.ts',
                    bytes: Buffer.byteLength('return oldValue();' + added),
                }),
            ]);
            expect(JSON.stringify(scan.dataManifest)).not.toContain(added);
        });
        it('never reads a credential file for a fix check: no read, no AI request, not checked', async () => {
            await withManifest();
            files.push({
                filename: '.npmrc',
                patch: '@@ -1,2 +1,2 @@\n-return oldValue();\n+' + added,
            });
            await issues.updateOne({}, { $set: { filePath: '.npmrc' } });
            try {
                await deliver('merged');
            } finally {
                files.pop();
            }
            expect(LLM.run).not.toHaveBeenCalled();
            expect(git.getFileContentAtRef).not.toHaveBeenCalledWith(
                expect.objectContaining({ path: '.npmrc' }),
            );
            expect((await issue())?.status).toBe('open');
            const scan: any = await scans.findOne({}).lean();
            expect(scan.dataManifest.later[0]).toMatchObject({
                kind: 'fix-check',
                path: '.npmrc',
                bytes: 0,
                refused: true,
            });
        });
        it('reads the merged lockfile once and retains the update on later advisory checks', async () => {
            await issues.deleteMany({});
            await watches.create({
                _id: 'watch',
                ...scope,
                repository,
                userId: 'owner',
                nextCheck: new Date('2100-01-01'),
                checkedAt: createdAt,
                packages: [{ name: 'fixture', version: '1.0.0', ids: ['OLD'] }],
            });
            const request = jest
                .spyOn(globalThis, 'fetch')
                .mockImplementation(async () =>
                    Response.json({ results: [{}] }),
                );
            await deliver('merged');
            await monitor.runDue();
            expect(await watches.findById('watch').lean()).toMatchObject({
                failed: false,
                packages: [{ version: '2.0.0', ids: [] }],
                fixes: [{ number: 7, ids: ['OLD'] }],
            });
            await watches.updateMany({}, { $set: { nextCheck: new Date(0) } });
            await monitor.runDue();
            expect(request).toHaveBeenCalledTimes(2);
            expect(git.getFileContentAtRef).toHaveBeenCalledTimes(1);
            expect(LLM.run).not.toHaveBeenCalled();
        });
    },
);
