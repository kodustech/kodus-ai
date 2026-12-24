/**
 * File updates of one pull request are written as a few statements on its
 * document, not one statement per file, and they leave everything else on the
 * files as it was.
 *
 * Runs against a REAL MongoDB in a throwaway database.
 */
import mongoose, { Connection, Model } from 'mongoose';

import { PullRequestsRepository } from './pullRequests.repository';
import {
    PullRequestsModel,
    PullRequestsSchema,
} from './schemas/pullRequests.model';
import {
    MAX_PATCH_BYTES_PER_FILE,
    TRUNCATED_DIFF_MARKER,
} from '../../../domain/pullRequests/utils/diff-budget';
import { resolveMongoTestGate } from '../../../../../test/integration/mongo-test-uri';

const gate = resolveMongoTestGate('kodus_test', false);
const TEST_DB = 'kodus_pr_file_updates_it';
const ORG = 'org-file-updates-it';

const file = (i: number, over: Record<string, unknown> = {}) => ({
    id: `file-${i}`,
    path: `src/file-${i}.ts`,
    filename: `file-${i}.ts`,
    previousName: '',
    status: 'modified',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    added: 1,
    deleted: 1,
    changes: 2,
    patch: '',
    patchTruncated: false,
    reviewMode: 'light_mode',
    suggestions: [{ id: `suggestion-${i}`, suggestionContent: 'kept' }],
    ...over,
});

let connection: Connection | null = null;
let available = false;

(gate.shouldSkip ? describe.skip : describe)(
    'pull request file updates (real MongoDB)',
    () => {
        let model: Model<PullRequestsModel>;
        let repository: PullRequestsRepository;

        beforeAll(async () => {
            connection = await mongoose
                .createConnection(gate.mongoUri, {
                    dbName: TEST_DB,
                    serverSelectionTimeoutMS: 2000,
                })
                .asPromise();
            available = true;
            await connection.dropDatabase();
            model = connection.model<PullRequestsModel>(
                PullRequestsModel.name,
                PullRequestsSchema,
            );
            await model.init();
            repository = new PullRequestsRepository(model as any);
        }, 30_000);

        beforeEach(async () => {
            await model.deleteMany({});
            jest.restoreAllMocks();
        });

        afterAll(async () => {
            if (connection) {
                if (available) await connection.dropDatabase();
                await connection.close();
            }
        });

        const insertPr = async (
            files: Array<Record<string, unknown>>,
            organizationId = ORG,
        ) => {
            const res = await model.collection.insertOne({
                organizationId,
                number: 1,
                title: 'PR 1',
                status: 'open',
                merged: false,
                provider: 'github',
                repository: { id: 'repo-1', name: 'repo-1' },
                files,
            } as any);
            return res.insertedId.toString();
        };

        const readFiles = async (id: string) =>
            (
                (await model.collection.findOne({
                    _id: new mongoose.Types.ObjectId(id),
                })) as any
            ).files as Array<Record<string, any>>;

        it('writes 3000 file updates carrying 8 MB of diffs in about 30 statements, each file with its own values', async () => {
            const count = 3000;
            const id = await insertPr(
                Array.from({ length: count }, (_, i) => file(i)),
            );
            const updateOne = jest.spyOn(model, 'updateOne');
            const bulkWrite = jest.spyOn(model, 'bulkWrite');

            const patchOf = (i: number) => `${i}:`.padEnd(2_600, 'x');
            const result = await repository.bulkApplyFileChanges(
                id,
                ORG,
                Array.from({ length: count }, (_, i) => ({
                    kind: 'updateFile' as const,
                    fileId: `file-${i}`,
                    data: {
                        patch: patchOf(i),
                        patchTruncated: false,
                        added: i,
                        status: 'added',
                    },
                })),
            );

            expect(result.errors).toEqual([]);
            expect(result.modified).toBe(count);
            expect(bulkWrite).not.toHaveBeenCalled();
            // ~8 MB of payload cut at 256 KB per statement: 32 statements
            // where one statement per file was 3000.
            expect(updateOne.mock.calls.length).toBeLessThanOrEqual(35);

            const files = await readFiles(id);
            expect(files).toHaveLength(count);
            for (const i of [0, 1499, 2999]) {
                expect(files[i]).toMatchObject({
                    id: `file-${i}`,
                    patch: patchOf(i),
                    added: i,
                    status: 'added',
                    reviewMode: 'light_mode',
                    suggestions: [
                        { id: `suggestion-${i}`, suggestionContent: 'kept' },
                    ],
                });
            }
        }, 60_000);

        it('adds 3000 files carrying 8 MB of diffs in about 30 statements, each file with its own diff and suggestions', async () => {
            const count = 3000;
            const id = await insertPr([]);
            const updateOne = jest.spyOn(model, 'updateOne');
            const bulkWrite = jest.spyOn(model, 'bulkWrite');

            const patchOf = (i: number) => `${i}:`.padEnd(2_600, 'z');
            const result = await repository.bulkApplyFileChanges(
                id,
                ORG,
                Array.from({ length: count }, (_, i) => ({
                    kind: 'addFile' as const,
                    file: file(i, { patch: patchOf(i) }) as any,
                })),
            );

            expect(result.errors).toEqual([]);
            expect(result.modified).toBe(count);
            expect(bulkWrite).not.toHaveBeenCalled();
            expect(updateOne.mock.calls.length).toBeLessThanOrEqual(35);

            const files = await readFiles(id);
            expect(files).toHaveLength(count);
            for (const i of [0, 1499, 2999]) {
                expect(files[i]).toMatchObject({
                    id: `file-${i}`,
                    patch: patchOf(i),
                    suggestions: [
                        { id: `suggestion-${i}`, suggestionContent: 'kept' },
                    ],
                });
            }
        }, 60_000);

        it('stores a value that looks like an expression as plain text', async () => {
            const id = await insertPr([file(0)]);

            await repository.bulkApplyFileChanges(id, ORG, [
                {
                    kind: 'updateFile',
                    fileId: 'file-0',
                    data: { patch: '$files', status: '$$REMOVE' },
                },
            ]);

            const [stored] = await readFiles(id);
            expect(stored.patch).toBe('$files');
            expect(stored.status).toBe('$$REMOVE');
        });

        it('leaves a field the update carries as undefined as it was stored, and writes a null', async () => {
            const id = await insertPr([
                file(0, { patch: '@@ -1 +1 @@\n-a\n+b\n', added: 4 }),
            ]);

            await repository.bulkApplyFileChanges(id, ORG, [
                {
                    kind: 'updateFile',
                    fileId: 'file-0',
                    data: {
                        patch: undefined,
                        added: undefined,
                        previousName: null as any,
                        status: 'removed',
                    },
                },
            ]);

            const [stored] = await readFiles(id);
            expect(stored.patch).toBe('@@ -1 +1 @@\n-a\n+b\n');
            expect(stored.added).toBe(4);
            expect(stored.previousName).toBeNull();
            expect(stored.status).toBe('removed');
        });

        it('keeps the suggestions another writer pushes while the files are being updated', async () => {
            const count = 3000;
            const id = await insertPr(
                Array.from({ length: count }, (_, i) => file(i)),
            );
            // The other writer pushes a suggestion every few milliseconds for
            // as long as the file updates run.
            const pushed: Array<{ fileIndex: number; suggestionId: string }> =
                [];
            let updating = true;
            const otherWriter = (async () => {
                for (let k = 0; updating; k++) {
                    const entry = {
                        fileIndex: (k * 53) % count,
                        suggestionId: `concurrent-${k}`,
                    };
                    await model.collection.updateOne(
                        {
                            _id: new mongoose.Types.ObjectId(id),
                            'files.id': `file-${entry.fileIndex}`,
                        },
                        {
                            $push: {
                                'files.$.suggestions': {
                                    id: entry.suggestionId,
                                    suggestionContent: 'concurrent',
                                },
                            },
                        } as any,
                    );
                    pushed.push(entry);
                    await new Promise((resolve) => setTimeout(resolve, 5));
                }
            })();
            const result = await repository
                .bulkApplyFileChanges(
                    id,
                    ORG,
                    Array.from({ length: count }, (_, i) => ({
                        kind: 'updateFile' as const,
                        fileId: `file-${i}`,
                        data: { patch: `${i}:`.padEnd(2_600, 'x') },
                    })),
                )
                .finally(() => {
                    updating = false;
                });
            await otherWriter;

            expect(pushed.length).toBeGreaterThan(1);
            expect(result.errors).toEqual([]);
            const files = await readFiles(id);
            for (const { fileIndex, suggestionId } of pushed) {
                expect(
                    files[fileIndex].suggestions.map((s: any) => s.id),
                ).toContain(suggestionId);
            }
            expect(
                files.every((f, i) => f.patch === `${i}:`.padEnd(2_600, 'x')),
            ).toBe(true);
        }, 120_000);

        it('keeps suggestions pushed in the same call and skips a file that is gone', async () => {
            const id = await insertPr([file(0), file(1)]);

            const result = await repository.bulkApplyFileChanges(id, ORG, [
                {
                    kind: 'updateFile',
                    fileId: 'file-0',
                    data: { patch: 'new diff', patchTruncated: false },
                },
                {
                    kind: 'addSuggestions',
                    fileId: 'file-0',
                    suggestions: [{ id: 'suggestion-new' } as any],
                },
                {
                    kind: 'updateFile',
                    fileId: 'file-removed',
                    data: { patch: 'never stored' },
                },
            ]);

            expect(result.errors).toEqual([]);
            const files = await readFiles(id);
            expect(files).toHaveLength(2);
            expect(files[0].patch).toBe('new diff');
            expect(files[0].suggestions.map((s: any) => s.id)).toEqual([
                'suggestion-0',
                'suggestion-new',
            ]);
            expect(files[1]).toMatchObject(file(1));
        });

        it('applies the later of two updates of one file', async () => {
            const id = await insertPr([file(0)]);

            await repository.bulkApplyFileChanges(id, ORG, [
                { kind: 'updateFile', fileId: 'file-0', data: { added: 1 } },
                { kind: 'updateFile', fileId: 'file-0', data: { added: 2 } },
            ]);

            const [stored] = await readFiles(id);
            expect(stored.added).toBe(2);
        });

        it('does not touch the pull request of another organization', async () => {
            const id = await insertPr([file(0)], 'another-org');

            const result = await repository.bulkApplyFileChanges(id, ORG, [
                {
                    kind: 'updateFile',
                    fileId: 'file-0',
                    data: { patch: 'foreign write' },
                },
            ]);

            expect(result.modified).toBe(0);
            const [stored] = await readFiles(id);
            expect(stored.patch).toBe('');
        });

        it('adds a file to a document near the size limit when the same call shrinks a stored patch', async () => {
            // 16.65 MB stored: adding 190 KB before the shrink would pass the
            // 16 MB document limit, though the final document is far under it.
            const id = await insertPr([
                file(0, { patch: 'o'.repeat(16_650_000) }),
            ]);
            const added = 'a'.repeat(190_000);

            const result = await repository.bulkApplyFileChanges(id, ORG, [
                {
                    kind: 'addFile',
                    file: file(1, { patch: added, suggestions: [] }) as any,
                },
                {
                    kind: 'updateFile',
                    fileId: 'file-0',
                    data: { patch: 'small', patchTruncated: false },
                },
            ]);

            expect(result.errors).toEqual([]);
            const files = await readFiles(id);
            expect(files.map((f) => [f.id, f.patch])).toEqual([
                ['file-0', 'small'],
                ['file-1', added],
            ]);
        }, 60_000);

        it('clamps an oversized patch and marks the file truncated, on updates and additions', async () => {
            const id = await insertPr([file(0)]);
            const huge = 'y'.repeat(300_000);

            await repository.bulkApplyFileChanges(id, ORG, [
                {
                    kind: 'updateFile',
                    fileId: 'file-0',
                    data: { patch: huge, patchTruncated: false },
                },
                {
                    kind: 'addFile',
                    file: file(1, { patch: huge }) as any,
                },
            ]);

            // The head of the diff, cut to fit the marker in the 200 KB cap.
            const clamped =
                'y'.repeat(
                    MAX_PATCH_BYTES_PER_FILE -
                        Buffer.byteLength(TRUNCATED_DIFF_MARKER, 'utf8'),
                ) + TRUNCATED_DIFF_MARKER;
            const files = await readFiles(id);
            expect(files.map((f) => f.id)).toEqual(['file-0', 'file-1']);
            for (const stored of files) {
                expect(stored.patch).toBe(clamped);
                expect(stored.patchTruncated).toBe(true);
            }
        });
    },
);
