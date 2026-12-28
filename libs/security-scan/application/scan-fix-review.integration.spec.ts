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
import * as fixReaders from '../domain/fix-readers';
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
        it('links and checks a change whose paths start with a slash, as Azure Repos lists them', async () => {
            const list = jest
                .spyOn(git, 'getFilesByPullRequestId')
                .mockResolvedValue([{ ...files[0], filename: '/example.ts' }]);
            await deliver('open');
            expect((await issue())?.candidateFixes).toHaveLength(1);
            await deliver('merged');
            expect((await issue())?.status).toBe('resolved');
            list.mockRestore();
        });
        it('checks a merge known by a shortened commit id, as Bitbucket Cloud sends it', async () => {
            await deliver('merged', 'main', ++seq, 7, sha.slice(0, 12));
            const done: any = await issue();
            expect(done.status).toBe('resolved');
            expect(done.verifiedFixes[0].sha).toBe(sha);
            expect(git.compareCommits).not.toHaveBeenCalled();
        });
        it('checks an issue whose last scan stopped at its spending limit', async () => {
            await scans.updateMany(
                {},
                { $set: { status: 'stopped_by_budget' } },
            );
            await deliver('merged');
            expect((await issue())?.status).toBe('resolved');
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
        it('keeps a fixed issue closed when a later pull request leaves its other place as it always was', async () => {
            await deliver('merged');
            await issues.updateMany(
                {},
                {
                    $set: {
                        occurrences: [
                            { filePath: 'example.ts' },
                            { filePath: 'untouched.ts' },
                        ],
                    },
                },
            );
            const later = 'c'.repeat(40);
            git.getDefaultBranchHead.mockResolvedValue({
                branch: 'main',
                sha: later,
            });
            git.getFileContentAtRef.mockImplementation(
                async ({ path, ref }: { path: string; ref: string }) =>
                    path === 'untouched.ts' ? 'same' : path + ref,
            );
            await deliver(
                'merged',
                'main',
                (Date.now() - createdAt.getTime()) / 10000 + 10,
                8,
                later,
            );
            expect((await issue())?.status).toBe('resolved');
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
            ).toBe(3);
            expect(git.getFileContentAtRef).toHaveBeenCalledTimes(2);
            expect(access.scope).toHaveBeenCalledTimes(1);
            expect(resolveScanModel).toHaveBeenCalledTimes(1);
            for (let batch = 0; batch < 2; batch++) {
                await jobs.updateMany(
                    { due: { $exists: true } },
                    { $set: { due: new Date(0) } },
                );
                await service.runDue();
            }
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
        it('checks a fix under a later commit on a platform that cannot compare commits, and still not one that commit undid', async () => {
            git.getDefaultBranchHead.mockResolvedValue({
                branch: 'main',
                sha: 'd'.repeat(40),
            });
            git.compareCommits.mockResolvedValue(undefined);
            await deliver('merged');
            expect((await issue())?.status).toBe('resolved');

            await jobs.deleteMany({});
            await issues.updateMany(
                {},
                { $set: { status: 'open' }, $unset: { verifiedFixes: 1 } },
            );
            git.getFileContentAtRef.mockImplementation(async ({ ref }) =>
                ref === sha ? added : 'return oldValue();',
            );
            await deliver('merged');
            expect((await issue())?.status).toBe('open');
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
                {
                    $set: {
                        occurrences: [
                            { filePath: 'other.ts', startLine: 4, endLine: 4 },
                        ],
                    },
                },
            );
            await deliver('merged');
            // The primary place is asked; the untouched occurrence keeps the
            // issue open and says so.
            expect(LLM.run).toHaveBeenCalledTimes(2);
            expect(await issue()).toMatchObject({
                status: 'open',
                fixChecks: [
                    { verdict: 'not_confirmed', reason: 'also at 1 place' },
                ],
            });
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
                    bytes: expect.any(Number),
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
            expect(await issue()).toMatchObject({
                status: 'open',
                fixChecks: [
                    { verdict: 'not_checked', reason: 'credential file' },
                ],
            });
            const scan: any = await scans.findOne({}).lean();
            expect(scan.dataManifest.later[0]).toMatchObject({
                kind: 'fix-check',
                path: '.npmrc',
                bytes: 0,
                refused: true,
            });
        });
        const patchAt = (line: number, text = added) =>
            `@@ -${line},1 +${line},1 @@\n-return oldValue();\n+${text}`;
        const withFiles = async (
            extra: typeof files,
            run: () => Promise<void>,
        ) => {
            files.push(...extra);
            try {
                await run();
            } finally {
                files.splice(files.length - extra.length, extra.length);
            }
        };
        const fileOf = (line: number, text: string) =>
            [...Array(line - 1).fill('const filler = 1;'), text].join('\n');

        it('leaves a finding whose attack path spans files open when the PR changes only the place it ends at', async () => {
            await issues.updateOne(
                {},
                {
                    $set: {
                        'evidence.attackPath': [
                            { file: 'example.ts', line: 1, note: 'sink' },
                            { file: 'b.ts', line: 5, note: 'source' },
                        ],
                    },
                },
            );
            // The line is corrected; asked of the whole path, it is not.
            jest.mocked(LLM.run)
                .mockResolvedValueOnce({
                    result: 'fixed',
                    evidence: added,
                } as never)
                .mockResolvedValueOnce({
                    result: 'unchanged',
                    evidence: '',
                } as never);
            await deliver('merged');
            const done: any = await issue();
            expect(done.status).toBe('open');
            expect(done.verifiedFixes ?? []).toEqual([]);
            expect(done.fixChecks[0]).toMatchObject({
                number: 7,
                sha,
                verdict: 'not_confirmed',
                code: 'path-open',
                places: [
                    { file: 'example.ts', verdict: 'confirmed', quote: added },
                    { file: 'b.ts', verdict: 'untouched' },
                ],
            });
        });

        it('closes a finding that holds an assumption, whose path spans files, once the whole path is judged closed', async () => {
            await issues.updateOne(
                {},
                {
                    $set: {
                        'evidence.assumption': 'ids can be guessed',
                        'evidence.attackPath': [
                            { file: 'example.ts', line: 1, note: 'sink' },
                            { file: 'b.ts', line: 5, note: 'source' },
                        ],
                    },
                },
            );
            await deliver('merged');
            expect((await issue())?.status).toBe('resolved');
            const calls = jest.mocked(LLM.run).mock.calls.map(([c]: any) => c);
            expect(calls.map((c) => c.runName)).toEqual([
                'deep-scan.verify-fix',
                'deep-scan.verify-fix-path',
            ]);
            for (const c of calls)
                expect(c.user).toContain('ids can be guessed');
        });

        it('reads a file past 16 KB around the place and confirms', async () => {
            const maxBytes = 400_000;
            const before = fileOf(1200, 'return oldValue();');
            const after = fileOf(1200, added);
            expect(before.length).toBeGreaterThan(16_000);
            const original = files[0].patch;
            files[0].patch = patchAt(1200);
            await issues.updateOne({}, { $set: { startLine: 1200 } });
            git.getFileContentAtRef.mockImplementation(async (a: any) => {
                const text = a.ref === old ? before : after;
                if (text.length > a.maxBytes)
                    throw new Error(
                        `${a.path} is ${text.length} bytes, more than ${a.maxBytes}`,
                    );
                expect(a.maxBytes).toBe(maxBytes);
                return text;
            });
            try {
                await deliver('merged');
            } finally {
                files[0].patch = original;
            }
            expect((await issue())?.status).toBe('resolved');
            const sent = JSON.parse(
                String(jest.mocked(LLM.run).mock.calls[0][0].user).replace(
                    /^[^{]*|[^}]*$/g,
                    '',
                ),
            );
            expect(sent.before.text.split('\n').length).toBeLessThanOrEqual(
                121,
            );
        });

        it('keeps the issue open when the PR changes only the primary place of three', async () => {
            await issues.updateOne(
                {},
                {
                    $set: {
                        occurrences: [20, 30, 40].map((n) => ({
                            filePath: 'other.ts',
                            startLine: n,
                            endLine: n,
                        })),
                    },
                },
            );
            await deliver('merged');
            const found: any = await issue();
            expect(found.status).toBe('open');
            expect(found.fixChecks[0]).toMatchObject({
                verdict: 'not_confirmed',
                reason: 'also at 3 places',
            });
        });

        it('leaves one entry when two checks of the same commit end at once', async () => {
            const found: any = await issue();
            const entry = (at: string, n = 7) => ({
                number: n,
                url,
                sha,
                at,
                model: '',
                verdict: 'not_confirmed',
                places: [],
            });
            const record = (e: any) =>
                (service as any).recordCheck({ _id: found._id }, e);
            await Promise.all([record(entry('1')), record(entry('2'))]);
            expect(((await issue()) as any).fixChecks).toHaveLength(1);
            for (let n = 10; n < 16; n++) await record(entry('3', n));
            expect(
                ((await issue()) as any).fixChecks.map((c: any) => c.number),
            ).toEqual([11, 12, 13, 14, 15]);
        });

        it('starts the next job at the issue the time ran out in, instead of skipping it', async () => {
            const current = await issue();
            if (!current) throw Error();
            const { _id, ...copy } = current;
            await issues.collection.insertOne({ ...copy });
            const stop = new AbortController();
            const timeout = jest
                .spyOn(AbortSignal, 'timeout')
                .mockReturnValue(stop.signal);
            jest.mocked(LLM.run)
                .mockResolvedValueOnce({
                    result: 'fixed',
                    evidence: added,
                } as never)
                .mockImplementationOnce(async () => {
                    stop.abort();
                    throw stop.signal.reason;
                });
            await deliver('merged');
            timeout.mockRestore();
            const open = await issues
                .find({ status: IssueStatus.OPEN })
                .lean()
                .exec();
            expect(open).toHaveLength(1);
            expect((open[0] as any).fixChecks ?? []).toEqual([]);
            await jobs.updateMany(
                { due: { $exists: true } },
                { $set: { due: new Date(0) } },
            );
            await service.runDue();
            expect(
                await issues.countDocuments({ status: IssueStatus.RESOLVED }),
            ).toBe(2);
        });

        it('sends no model request for a file above the read cap', async () => {
            git.getFileContentAtRef.mockImplementation(async (a: any) => {
                throw new Error(
                    `${a.path} is 500000 bytes, more than ${a.maxBytes}`,
                );
            });
            await deliver('merged');
            expect(LLM.run).not.toHaveBeenCalled();
            expect(await issue()).toMatchObject({
                status: 'open',
                fixChecks: [
                    {
                        verdict: 'not_confirmed',
                        reason: 'file too large to read around line 1',
                    },
                ],
            });
        });

        it('never resolves on a quote that is not in the change', async () => {
            jest.mocked(LLM.run).mockResolvedValue({
                result: 'fixed',
                evidence: 'return somethingElse();',
            } as never);
            await deliver('merged');
            const found: any = await issue();
            expect(found.status).toBe('open');
            expect(found.verifiedFixes).toBeUndefined();
            expect(found.fixChecks[0]).toMatchObject({
                verdict: 'not_confirmed',
                reason: 'quote is not in the change',
            });
        });

        it('says the change does not touch the sink when only a step elsewhere changed', async () => {
            await issues.updateOne(
                {},
                {
                    $set: {
                        'startLine': 50,
                        'evidence.attackPath': [
                            { file: 'example.ts', line: 1, note: 'source' },
                        ],
                    },
                },
            );
            await deliver('merged');
            expect(await issue()).toMatchObject({
                status: 'open',
                fixChecks: [
                    {
                        reason: 'the PR does not change the line where the problem happens',
                    },
                ],
            });
        });

        const readerCheck = (commitSha: string) => ({
            status: 'clear',
            readers: [
                { file: 'app/a.ts', line: 3, kind: 'production' },
                { file: 'example.ts', line: 9, kind: 'production' },
                { file: 'app/a.spec.ts', line: 1, kind: 'test' },
            ],
            totalReaders: 3,
            searchedLiterals: ['x'],
            checked: 'source-only',
            commitSha,
            blobShas: {},
        });
        it('notes untouched readers from the stored check without searching again, never in the verdict', async () => {
            await issues.updateOne(
                {},
                {
                    $set: {
                        'evidence.attackPath': [],
                        'evidence.readerCheck': readerCheck(old),
                    },
                },
            );
            await deliver('merged');
            const found: any = await issue();
            expect(found.status).toBe('resolved');
            expect(found.fixChecks[0].readers).toEqual({
                untouched: 1,
                sample: [{ file: 'app/a.ts', line: 3 }],
            });
        });
        it('omits the readers note when the stored check is stale', async () => {
            await issues.updateOne(
                {},
                {
                    $set: {
                        'evidence.attackPath': [],
                        'evidence.readerCheck': readerCheck('f'.repeat(40)),
                    },
                },
            );
            await deliver('merged');
            const found: any = await issue();
            expect(found.fixChecks[0].verdict).toBe('confirmed');
            expect(found.fixChecks[0].readers).toBeUndefined();
        });

        it('records a closed reason when the PR touched the issue but the scan owner is gone', async () => {
            await scans.updateOne({}, { $unset: { 'requestedBy.userId': 1 } });
            await deliver('merged');
            expect(await issue()).toMatchObject({
                status: 'open',
                fixChecks: [
                    { verdict: 'not_checked', code: 'scan-owner-missing' },
                ],
            });
            expect(LLM.run).not.toHaveBeenCalled();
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
        it('sends nothing on a merge when the alerts are off', async () => {
            await issues.deleteMany({});
            await watches.create({
                _id: 'watch',
                ...scope,
                repository,
                userId: 'owner',
                alerts: false,
                nextCheck: new Date('9999-01-01'),
                checkedAt: createdAt,
                packages: [{ name: 'fixture', version: '1.0.0', ids: ['OLD'] }],
            });
            const request = jest.spyOn(globalThis, 'fetch');
            await deliver('merged');
            await monitor.runDue();
            expect(request).not.toHaveBeenCalled();
            expect((await watches.findById('watch').lean())?.merge).toBe(
                undefined,
            );
        });
    },
);
