import { ScanFixJobSchema } from '@libs/platformData/infrastructure/adapters/repositories/schemas/scan-fix-job.model';
/**
 * What a pull request webhook costs the PR document, measured against a REAL
 * MongoDB through the real save path (SavePullRequestUseCase →
 * PullRequestsService → PullRequestsRepository).
 *
 * A PR with 300 files is opened, reviewed, then gets events that change no
 * file: a close (no file fetch) and a synchronize whose files are the ones
 * already stored. Neither may rewrite the files, and the close must not wipe
 * what the review recorded on them (reviewMode, codeReviewModelUsed). A push
 * that edits one file writes that file only.
 *
 * Command monitoring counts the write statements the server received and the
 * bytes it sent back.
 */
import mongoose, { Connection, Model } from 'mongoose';

import { PlatformType } from '@libs/core/domain/enums';
import { PullRequestsRepository } from '@libs/platformData/infrastructure/adapters/repositories/pullRequests.repository';
import {
    PullRequestsModel,
    PullRequestsSchema,
} from '@libs/platformData/infrastructure/adapters/repositories/schemas/pullRequests.model';
import { PullRequestsService } from '@libs/platformData/infrastructure/adapters/services/pullRequests.service';

import { SavePullRequestUseCase } from './save.use-case';
import { resolveMongoTestGate } from '../../../../../test/integration/mongo-test-uri';

// Runs in CI (TEST_MONGODB_URI); skips locally without it, fails in CI
// when the URI is missing instead of passing with nothing asserted.
// No API_MG_DB_HOST fallback: that is a docker-network hostname that never
// resolves from the host, so a local .env carrying it must skip, not fail.
const gate = resolveMongoTestGate('kodus_test', false);
const TEST_DB = 'kodus_pr_webhook_writes_it';
const ORG = 'org-webhook-it';
const FILES = 300;
const PATCH =
    '@@ -1,40 +1,40 @@\n' + '-old line of code\n+new line of code\n'.repeat(40);

const file = (i: number, patch = PATCH) => ({
    filename: `src/module-${i}/file-${i}.ts`,
    sha: `sha-${i}`,
    status: 'modified',
    additions: 40,
    deletions: 40,
    changes: 80,
    patch,
});

const payload = (action: string, number = 7) => ({
    action,
    repository: {
        id: 4242,
        name: 'repo-it',
        full_name: 'acme/repo-it',
        html_url: 'https://github.com/acme/repo-it',
    },
    pull_request: {
        number,
        title: 'A wide change',
        state: action === 'closed' ? 'closed' : 'open',
        merged: false,
        closed_at: action === 'closed' ? '2026-11-18T12:00:00Z' : null,
        user: { login: 'dev', id: 1 },
        requested_reviewers: [],
        assignees: [],
        head: {
            ref: 'feat',
            sha: 'head-sha',
            repo: { full_name: 'acme/repo-it' },
        },
        base: {
            ref: 'main',
            sha: 'base-sha',
            repo: { full_name: 'acme/repo-it' },
        },
        html_url: `https://github.com/acme/repo-it/pull/${number}`,
    },
});

type Cost = {
    fileWrites: number;
    writes: number;
    aggregates: number;
    replyBytes: number;
    commands: Record<string, number>;
};

let connection: Connection | null = null;
let available = false;

(gate.shouldSkip ? describe.skip : describe)(
    'pull request webhook writes (real MongoDB)',
    () => {
        let model: Model<PullRequestsModel>;
        let useCase: SavePullRequestUseCase;
        let service: PullRequestsService;
        let filesFromApi: ReturnType<typeof file>[];
        const tracked = new Map<number, string>();
        let cost: Cost;

        beforeAll(async () => {
            const uri = gate.mongoUri;
            connection = await mongoose
                .createConnection(uri, {
                    dbName: TEST_DB,
                    monitorCommands: true,
                    serverSelectionTimeoutMS: 2000,
                })
                .asPromise();
            available = true;
            await connection.dropDatabase();

            const client = connection.getClient();
            client.on('commandStarted', (event) => {
                const cmd = event.command;
                // The command's own key names the collection (a findAndModify
                // also carries an `update` key: its update document).
                const target = cmd[event.commandName];
                if (target !== 'pullRequests' || !cost) return;
                tracked.set(event.requestId, event.commandName);
                cost.commands[event.commandName] =
                    (cost.commands[event.commandName] ?? 0) + 1;
                if (event.commandName === 'update') {
                    const statements = cmd.updates ?? [];
                    cost.writes += statements.length;
                    // A statement that rewrites files: a positional `$set`, or
                    // a pipeline that sets the whole `files` array.
                    cost.fileWrites += statements.filter((s: any) =>
                        Array.isArray(s.u)
                            ? s.u.some((stage: any) => stage?.$set?.files)
                            : Object.keys(s.u?.$set ?? {}).some((k) =>
                                  k.startsWith('files.$.patch'),
                              ),
                    ).length;
                }
                if (event.commandName === 'findAndModify') cost.writes += 1;
                if (event.commandName === 'aggregate') cost.aggregates += 1;
            });
            client.on('commandSucceeded', (event) => {
                if (!tracked.delete(event.requestId)) return;
                cost.replyBytes += mongoose.mongo.BSON.calculateObjectSize(
                    event.reply as any,
                );
            });

            model = connection.model<PullRequestsModel>(
                PullRequestsModel.name,
                PullRequestsSchema,
            );
            await model.init();

            const repository = new PullRequestsRepository(model as any);
            // Any provider call the save makes besides files and commits answers
            // "nothing known", as for a user without a linked account.
            const codeManagement = new Proxy(
                {
                    getFilesByPullRequestId: async () => filesFromApi,
                    getCommitsForPullRequestForCodeReview: async () => [
                        {
                            sha: 'c1',
                            message: 'change',
                            author: { name: 'dev' },
                        },
                    ],
                } as Record<string, unknown>,
                {
                    get: (target, key: string) =>
                        Object.hasOwn(target, key)
                            ? target[key]
                            : async () => undefined,
                },
            );
            service = new PullRequestsService(
                repository as any,
                codeManagement as any,
            );
            useCase = new SavePullRequestUseCase(
                {
                    findIntegrationConfigWithTeams: async () => [
                        {
                            team: {
                                uuid: 'team-it',
                                organization: { uuid: ORG },
                            },
                        },
                    ],
                } as any,
                service as any,
                codeManagement as any,
                connection.model('ScanFixJob', ScanFixJobSchema),
            );
            for (const target of [service, useCase] as any[]) {
                target.logger = { log() {}, warn() {}, error() {}, debug() {} };
            }
        }, 30_000);

        afterAll(async () => {
            if (connection) {
                if (available) await connection.dropDatabase();
                await connection.close();
            }
        });

        const measure = async (run: () => Promise<unknown>): Promise<Cost> => {
            cost = {
                fileWrites: 0,
                writes: 0,
                aggregates: 0,
                replyBytes: 0,
                commands: {},
            };
            await run();
            return { ...cost };
        };
        const webhook = (action: string, number = 7) =>
            useCase.execute({
                payload: payload(action, number),
                platformType: PlatformType.GITHUB,
                event: 'pull_request',
            });
        const stored = async () => {
            const doc: any = await model
                .findOne({ organizationId: ORG, number: 7 })
                .lean();
            return { doc, bytes: mongoose.mongo.BSON.calculateObjectSize(doc) };
        };

        it('an event that changes no file does not rewrite the files', async () => {
            filesFromApi = Array.from({ length: FILES }, (_, i) => file(i));
            await measure(() => webhook('opened'));

            // The review records how each file was reviewed.
            await service.aggregateAndSaveDataStructure(
                {
                    ...payload('synchronize').pull_request,
                    repository: { id: '4242' },
                },
                { id: '4242', name: 'repo-it' },
                filesFromApi.map((f) => ({
                    ...f,
                    reviewMode: 'heavy_mode',
                    codeReviewModelUsed: {
                        generateSuggestions: 'model-x',
                        safeguard: 'model-y',
                    },
                })),
                [],
                [],
                PlatformType.GITHUB,
                { organizationId: ORG, teamId: 'team-it' },
                [],
                undefined,
                { keepStoredState: true },
            );
            const reviewed = await stored();
            expect(reviewed.doc.files).toHaveLength(FILES);

            // Another pull request of this team, and the same number in
            // another organization: the close may touch neither.
            const jobs = connection!.collection<any>('scan_fix_jobs');
            const others = [
                { _id: 'sibling', organizationId: ORG, number: 8 },
                { _id: 'other-org', organizationId: 'org-other', number: 7 },
            ].map((job) => ({
                ...job,
                teamId: 'team-it',
                platform: PlatformType.GITHUB,
                host: 'github.com',
                repositoryId: '4242',
                branch: 'main',
                state: 'open',
                eventAt: new Date('2026-11-01T00:00:00Z'),
                claim: 'held',
            }));
            await jobs.insertMany(others);

            const closed = await measure(() => webhook('closed'));
            const afterClose = await stored();
            expect(
                await jobs
                    .find({ _id: { $in: others.map((o) => o._id) } })
                    .sort({ _id: -1 })
                    .toArray(),
            ).toEqual(others);
            expect(
                await connection!
                    .collection('scan_fix_jobs')
                    .findOne({ organizationId: ORG, number: 7 }),
            ).toMatchObject({
                state: 'closed',
                branch: 'main',
                host: 'github.com',
                teamId: 'team-it',
            });
            const resync = await measure(() => webhook('synchronize'));

            filesFromApi = filesFromApi.map((f, i) =>
                i === 3 ? file(3, PATCH + '+one more line\n') : f,
            );
            const onePush = await measure(() => webhook('synchronize'));
            const afterPush = await stored();

            console.log(
                '[pr-webhook-it] ' +
                    JSON.stringify({
                        documentBytes: reviewed.bytes,
                        closed,
                        resync,
                        onePush,
                    }),
            );

            // A close rewrites no file and reads/returns no copy of the document.
            expect(closed.fileWrites).toBe(0);
            expect(closed.aggregates).toBe(0);
            expect(closed.replyBytes).toBeLessThan(reviewed.bytes);
            // ...and keeps what the review recorded on each file.
            expect(afterClose.doc.status).toBe('closed');
            expect(
                afterClose.doc.files.every(
                    (f: any) =>
                        f.reviewMode === 'heavy_mode' &&
                        f.codeReviewModelUsed?.generateSuggestions ===
                            'model-x',
                ),
            ).toBe(true);
            // A synchronize whose files are the stored ones rewrites none of them,
            // and the totals are not recomputed.
            expect(resync.fileWrites).toBe(0);
            expect(resync.aggregates).toBe(0);
            // A push that edits one file writes that file.
            expect(onePush.fileWrites).toBe(1);
            expect(afterPush.doc.files[3].patch).toContain('+one more line');
            expect(afterPush.doc.files).toHaveLength(FILES);
            // The push keeps what the review recorded on the files it did not edit.
            expect(afterPush.doc.files[5].reviewMode).toBe('heavy_mode');
        }, 120_000);

        // A PR's second event, before any review wrote to it: the files the
        // provider sends are the ones the first event stored, so none of them
        // may be rewritten. Same for a file a later event added.
        it('the next event of a new pull request rewrites none of the files the previous one stored', async () => {
            const NUMBER = 21;
            // The next case runs on the files the first case left.
            const previous = filesFromApi;
            filesFromApi = Array.from({ length: FILES }, (_, i) => file(i));
            await measure(() => webhook('opened', NUMBER));
            const second = await measure(() => webhook('synchronize', NUMBER));

            filesFromApi = [...filesFromApi, file(FILES)];
            const added = await measure(() => webhook('synchronize', NUMBER));
            const afterAdd = await measure(() =>
                webhook('synchronize', NUMBER),
            );
            const doc: any = await model
                .findOne({ organizationId: ORG, number: NUMBER })
                .lean();
            filesFromApi = previous;

            console.log(
                '[pr-webhook-it] ' +
                    JSON.stringify({ second, added, afterAdd }),
            );

            expect(second.fileWrites).toBe(0);
            expect(added.fileWrites).toBe(0);
            expect(afterAdd.fileWrites).toBe(0);
            expect(doc.files).toHaveLength(FILES + 1);
            expect(doc.files.every((f: any) => f.patch === PATCH)).toBe(true);
        }, 120_000);

        // The same over the 8 MB budget of embedded diffs: the second event
        // cuts and drops the same diffs the first one did, so it finds every
        // file as stored. Big diffs alternate with small ones (which still fit
        // after the cut), some files come without a diff, one is binary, one
        // renamed, one past the per-file cap.
        it('the next event of a pull request over the diff budget rewrites none of its files', async () => {
            const NUMBER = 22;
            const previous = filesFromApi;
            const big = (i: number) =>
                `@@ -1 +1 @@ big-${i}\n`.padEnd(190_000, '+');
            const files: any[] = [];
            for (let i = 0; i < 62; i++) {
                files.push(file(1000 + i, big(i)));
                if (i % 3 === 0) files.push(file(2000 + i, `@@ small-${i}\n`));
                if (i % 7 === 0) files.push(file(3000 + i, undefined as any));
            }
            files.push({
                ...file(4000, 'GIT binary patch\nzcmV\n'),
                filename: 'assets/logo.png',
            });
            files.push({
                ...file(4001, '@@ renamed\n'),
                status: 'renamed',
                previous_filename: 'src/old-name.ts',
            });
            files.push(file(4002, '+'.repeat(250_000)));
            filesFromApi = files;

            await measure(() => webhook('opened', NUMBER));
            const second = await measure(() => webhook('synchronize', NUMBER));
            const third = await measure(() => webhook('synchronize', NUMBER));
            const doc: any = await model
                .findOne({ organizationId: ORG, number: NUMBER })
                .lean();
            filesFromApi = previous;

            const embedded = doc.files.reduce(
                (n: number, f: any) => n + Buffer.byteLength(f.patch ?? ''),
                0,
            );
            console.log(
                '[pr-webhook-it] ' +
                    JSON.stringify({
                        rawBytes: files.reduce(
                            (n, f) => n + Buffer.byteLength(f.patch ?? ''),
                            0,
                        ),
                        embedded,
                        truncated: doc.files.filter(
                            (f: any) => f.patchTruncated,
                        ).length,
                        second,
                        third,
                    }),
            );

            expect(doc.files).toHaveLength(files.length);
            expect(embedded).toBeLessThanOrEqual(8_000_000);
            expect(doc.files.some((f: any) => f.patchTruncated)).toBe(true);
            expect(second.fileWrites).toBe(0);
            expect(third.fileWrites).toBe(0);
        }, 300_000);

        // Runs on the PR the case above left stored.
        it('a save that writes no file repairs totals left stale, and writes nothing when they are right', async () => {
            const expected = (doc: any) => ({
                totalAdded: doc.files.reduce(
                    (n: number, f: any) => n + (f.added ?? 0),
                    0,
                ),
                totalDeleted: doc.files.reduce(
                    (n: number, f: any) => n + (f.deleted ?? 0),
                    0,
                ),
                totalChanges: doc.files.reduce(
                    (n: number, f: any) => n + (f.changes ?? 0),
                    0,
                ),
            });
            const totals = (doc: any) => ({
                totalAdded: doc.totalAdded,
                totalDeleted: doc.totalDeleted,
                totalChanges: doc.totalChanges,
            });
            // Totals a save left behind when its totals step failed.
            const breakTotals = () =>
                model.updateOne(
                    { organizationId: ORG, number: 7 },
                    {
                        $set: {
                            totalAdded: 1,
                            totalDeleted: 2,
                            totalChanges: 3,
                        },
                    },
                );

            // The repair rewrites no file: the totals come from the stored
            // ones, server-side.
            await breakTotals();
            const closed = await measure(() => webhook('closed'));
            const afterClose = (await stored()).doc;
            expect(totals(afterClose)).toEqual(expected(afterClose));
            expect(closed.fileWrites).toBe(0);
            expect(afterClose.updatedAt).toBeInstanceOf(Date);

            await breakTotals();
            const resync = await measure(() => webhook('synchronize'));
            const afterResync = (await stored()).doc;
            expect(totals(afterResync)).toEqual(expected(afterResync));
            expect(resync.fileWrites).toBe(0);

            // Right totals: the update matches nothing, so nothing is written.
            await expect(
                (
                    service as any
                ).pullRequestsRepository.refreshFileTotalsIfStale(
                    String(afterResync._id),
                    ORG,
                ),
            ).resolves.toBe(false);

            // A backfilled PR stores the provider's totals and no file: an
            // empty list proves nothing, so its totals stay.
            const backfilled = await model.collection.insertOne({
                organizationId: ORG,
                number: 8,
                repository: { id: '4242', name: 'repo-it' },
                files: [],
                totalAdded: 120,
                totalDeleted: 30,
                totalChanges: 150,
            } as any);
            await expect(
                (
                    service as any
                ).pullRequestsRepository.refreshFileTotalsIfStale(
                    String(backfilled.insertedId),
                    ORG,
                ),
            ).resolves.toBe(false);
            const kept: any = await model
                .findById(backfilled.insertedId)
                .lean();
            expect(totals(kept)).toEqual({
                totalAdded: 120,
                totalDeleted: 30,
                totalChanges: 150,
            });
        }, 120_000);

        // Diffs within their 8 MB budget can still take a new pull request
        // past the 16 MB document limit when its files carry long paths. It
        // is then stored without its diffs, as before diffs were stored at
        // creation, and not lost.
        it('a new pull request whose files and diffs pass the document limit is stored without its diffs', async () => {
            const NUMBER = 23;
            const previous = filesFromApi;
            const longName = (i: number) =>
                `src/${'d'.repeat(1_400)}/${`f${i}-`.padEnd(1_400, 'x')}.ts`;
            filesFromApi = Array.from({ length: 3_000 }, (_, i) => ({
                ...file(i, `@@ -1 +1 @@ ${i}\n`.padEnd(2_600, '+')),
                filename: longName(i),
            }));

            await webhook('opened', NUMBER);
            const doc: any = await model
                .findOne({ organizationId: ORG, number: NUMBER })
                .lean();
            filesFromApi = previous;

            expect(doc).not.toBeNull();
            expect(doc.files).toHaveLength(3_000);
            expect(doc.files.every((f: any) => f.patch === undefined)).toBe(
                true,
            );
            expect(doc.files[2_999].path).toBe(longName(2_999));
        }, 300_000);
    },
);
