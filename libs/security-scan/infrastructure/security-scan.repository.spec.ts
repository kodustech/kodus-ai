import { reportCounts } from '../domain/report-changes';
import { SecurityScanRepository } from './security-scan.repository';

describe('SecurityScanRepository', () => {
    it('returns the stored document id as the scan uuid', async () => {
        const doc = {
            _doc: {
                _id: { toString: () => '6650a1b2c3d4e5f6a7b8c9d0' },
                organizationId: 'org-1',
                createdAt: new Date('2026-11-07T00:00:00Z'),
            },
            // What a schema transform does to toObject(): the id is gone.
            toObject: () => ({ organizationId: 'org-1' }),
        };
        const repository = new SecurityScanRepository({
            create: jest.fn(async () => doc),
        } as any);

        const scan = await repository.create({} as any);

        expect(scan.uuid).toBe('6650a1b2c3d4e5f6a7b8c9d0');
        expect(scan.createdAt).toBe('2026-11-07T00:00:00.000Z');
    });
});

describe('SecurityScanRepository.failStale', () => {
    it("fails a running or queued scan silent for longer than its state's window", async () => {
        const findOneAndUpdate = jest
            .fn()
            .mockReturnValue({ exec: async () => null })
            .mockReturnValueOnce({
                exec: async () => ({ _id: 'stale-0', status: 'failed' }),
            })
            .mockReturnValueOnce({
                exec: async () => ({ _id: 'stale-1', status: 'failed' }),
            });
        const repository = new SecurityScanRepository({
            findOneAndUpdate,
        } as any);
        const before = Date.now();

        await expect(
            repository.failStale('org-1', {
                runningMs: 60_000,
                queuedMs: 600_000,
            }),
        ).resolves.toBe(2);

        const [filter, update] = findOneAndUpdate.mock.calls[0] as unknown as [
            any,
            any,
        ];
        expect(filter.organizationId).toBe('org-1');
        const [running, queued] = filter.$or;
        expect(running.status).toBe('running');
        expect(running.updatedAt.$lt.getTime()).toBeLessThanOrEqual(
            before - 60_000 + 50,
        );
        // A queued scan waits for a worker as long as the backlog: it has the
        // longer window.
        expect(queued.status).toBe('queued');
        expect(queued.updatedAt.$lt.getTime()).toBeLessThanOrEqual(
            before - 600_000 + 50,
        );
        expect(queued.updatedAt.$lt.getTime()).toBeGreaterThan(
            before - 600_000 - 1_000,
        );
        expect(update.$set.status).toBe('failed');
        expect(update.$set.error).toMatch(/Interrupted/);
    });
});

describe('SecurityScanRepository: one active scan per repository', () => {
    const exec = (value: unknown) => ({ exec: jest.fn(async () => value) });

    it('keys a queued scan by its repository, so the unique index refuses a second', async () => {
        const create = jest.fn(async (doc) => ({
            _doc: { ...doc, _id: 'id-1' },
        }));
        const repository = new SecurityScanRepository({ create } as any);

        await repository.create({
            organizationId: 'org-1',
            repository: {
                platform: 'GITHUB',
                host: 'github.com',
                id: 'repo-1',
            },
            status: 'queued',
        } as any);
        // A GitLab project with the same id is another repository, and so is
        // a project 1 on another GitLab server.
        await repository.create({
            organizationId: 'org-1',
            repository: {
                platform: 'GITLAB',
                host: 'gitlab.a.io',
                id: 'repo-1',
            },
            status: 'queued',
        } as any);
        await repository.create({
            organizationId: 'org-1',
            repository: {
                platform: 'GITLAB',
                host: 'gitlab.b.io',
                id: 'repo-1',
            },
            status: 'queued',
        } as any);

        const keys = (create.mock.calls as unknown as [any][]).map(
            ([doc]) => doc.activeKey,
        );
        expect(keys).toEqual([
            'org-1:GITHUB:github.com:repo-1',
            'org-1:GITLAB:gitlab.a.io:repo-1',
            'org-1:GITLAB:gitlab.b.io:repo-1',
        ]);
    });

    it("finds a repository's active and latest scans by its platform and id", async () => {
        const query = {
            select: jest.fn(),
            sort: jest.fn(),
            exec: jest.fn(async () => null),
        };
        query.select.mockReturnValue(query);
        query.sort.mockReturnValue(query);
        const findOne = jest.fn(() => query);
        const repository = new SecurityScanRepository({ findOne } as any);
        const gitlab = {
            platform: 'GITLAB',
            host: 'gitlab.a.io',
            id: 'repo-1',
        };

        await repository.findActive('org-1', gitlab);
        await repository.findLatest('org-1', gitlab);

        for (const [filter] of findOne.mock.calls as unknown as [any][]) {
            expect(filter).toEqual(
                expect.objectContaining({
                    'organizationId': 'org-1',
                    'repository.platform': 'GITLAB',
                    'repository.host': 'gitlab.a.io',
                    'repository.id': 'repo-1',
                }),
            );
        }
        expect(findOne).toHaveBeenCalledTimes(2);
    });

    it('keeps what an application report could not read beside it, for the list that leaves the report out', async () => {
        const findOneAndUpdate = jest.fn(() => exec({ _doc: { _id: 'id-1' } }));
        const repository = new SecurityScanRepository({
            findOneAndUpdate,
        } as any);
        const applicationReport = {
            partial: false,
            catalog: false,
            sources: [{ packages: [{}], partial: false }],
            accounts: [{ status: 'failed' }],
            buckets: [],
        } as any;

        await repository.update('id-1', { applicationReport } as any);

        expect(findOneAndUpdate.mock.calls).toEqual([
            [
                { _id: 'id-1' },
                {
                    $set: {
                        applicationReport,
                        readGaps: ['cloud', 'alerts-off'],
                    },
                },
                { returnDocument: 'after' },
            ],
        ]);
    });

    it('frees the key when the scan ends and appends what it reported in the same write', async () => {
        const findOneAndUpdate = jest.fn(() => exec({ _doc: { _id: 'id-1' } }));
        const repository = new SecurityScanRepository({
            findOneAndUpdate,
        } as any);
        const reported = [{ filePath: 'src/a.ts' }] as any;

        await repository.update(
            'id-1',
            { status: 'completed' } as any,
            reported,
        );
        await repository.update('id-1', { status: 'running' } as any);

        const [, ended] = findOneAndUpdate.mock.calls[0] as unknown as [
            string,
            any,
        ];
        // Ended: the key is freed and no job holds it any more.
        expect(ended).toEqual({
            $set: { status: 'completed' },
            $unset: {
                activeKey: '',
                runningJobId: '',
                leaseExpiresAt: '',
                committedSpend: '',
            },
            $push: { reported: { $each: reported } },
        });
        const [, running] = findOneAndUpdate.mock.calls[1] as unknown as [
            string,
            any,
        ];
        expect(running).toEqual({ $set: { status: 'running' } });
    });

    it('lets a job claim an active scan only when no other job holds a live claim', async () => {
        const findOneAndUpdate = jest.fn(() => exec(null));
        const repository = new SecurityScanRepository({
            findOneAndUpdate,
        } as any);
        const before = Date.now();

        await expect(
            repository.claim('id-1', 'job-2', 60_000),
        ).resolves.toBeNull();

        const [filter, update] = findOneAndUpdate.mock.calls[0] as unknown as [
            any,
            any,
        ];
        expect(filter.status).toEqual({ $in: ['queued', 'running'] });
        expect(filter.$or).toEqual(
            expect.arrayContaining([
                { runningJobId: 'job-2' },
                { leaseExpiresAt: { $lt: expect.any(Date) } },
            ]),
        );
        expect(update.$set).toEqual(
            expect.objectContaining({
                status: 'running',
                runningJobId: 'job-2',
            }),
        );
        expect(update.$set.leaseExpiresAt.getTime()).toBeGreaterThanOrEqual(
            before + 60_000,
        );
    });

    it('frees the claim when the scan is queued for its next job', async () => {
        const findOneAndUpdate = jest.fn(() => exec({ _doc: { _id: 'id-1' } }));
        const repository = new SecurityScanRepository({
            findOneAndUpdate,
        } as any);

        await repository.update('id-1', { status: 'queued' } as any);

        const [, update] = findOneAndUpdate.mock.calls[0] as unknown as [
            string,
            any,
        ];
        // Handed on with nothing said of requests in flight: none were.
        expect(update.$unset).toEqual({
            runningJobId: '',
            leaseExpiresAt: '',
            committedSpend: '',
        });
    });

    it('keeps the committed spend a hand-off writes for the next slice', async () => {
        const findOneAndUpdate = jest.fn(() => exec({ _doc: { _id: 'id-1' } }));
        const repository = new SecurityScanRepository({
            findOneAndUpdate,
        } as any);
        const committedSpend = {
            usd: 0.01,
            inputTokens: 1_000,
            outputTokens: 1_000,
            requests: 1,
        };

        await repository.update('id-1', {
            status: 'queued',
            committedSpend,
        } as any);

        const [, update] = findOneAndUpdate.mock.calls[0] as unknown as [
            string,
            any,
        ];
        expect(update.$set.committedSpend).toEqual(committedSpend);
        expect(update.$unset).toEqual({ runningJobId: '', leaseExpiresAt: '' });
    });

    it('changes a status only from the states it is given', async () => {
        const findOneAndUpdate = jest.fn(() => exec(null));
        const repository = new SecurityScanRepository({
            findOneAndUpdate,
        } as any);

        await expect(
            repository.update('id-1', { status: 'running' } as any, undefined, {
                statuses: ['queued', 'running'] as any,
                ownedBy: 'job-1',
            }),
        ).resolves.toBeNull();

        const [filter] = findOneAndUpdate.mock.calls[0] as unknown as [any];
        expect(filter).toEqual({
            _id: 'id-1',
            status: { $in: ['queued', 'running'] },
            runningJobId: 'job-1',
        });
    });

    it('frees the key of a scan it fails as stale', async () => {
        const findOneAndUpdate = jest
            .fn()
            .mockReturnValue({ exec: async () => null })
            .mockReturnValueOnce({
                exec: async () => ({ _id: 'stale-0', status: 'failed' }),
            });
        const repository = new SecurityScanRepository({
            findOneAndUpdate,
        } as any);

        await repository.failStale('org-1', {
            runningMs: 60_000,
            queuedMs: 60_000,
        });

        const [, update] = findOneAndUpdate.mock.calls[0] as unknown as [
            any,
            any,
        ];
        expect(update.$unset).toEqual({
            activeKey: '',
            runningJobId: '',
            leaseExpiresAt: '',
        });
    });
});

describe('SecurityScanRepository.recordUnit', () => {
    const progress = { unitId: 'u1', state: 'done', findings: 1 } as any;
    const reported = [{ filePath: 'a.ts' }] as any;
    const updateOneReturning = (...matched: number[]) =>
        jest.fn(() => ({
            exec: jest.fn(async () => ({ matchedCount: matched.shift() ?? 1 })),
        }));

    it("appends a new area with the scan's other changes, guarded in the same write", async () => {
        const updateOne = updateOneReturning(1);
        const repository = new SecurityScanRepository({ updateOne } as any);

        await repository.recordUnit(
            'scan-1',
            progress,
            { outcome: { created: 1 } } as any,
            reported,
        );

        // One write: the check that the area has no entry is its filter.
        expect(updateOne).toHaveBeenCalledTimes(1);
        const [filter, update] = updateOne.mock.calls[0] as unknown as [
            any,
            any,
        ];
        expect(filter).toEqual({
            '_id': 'scan-1',
            'progress.unitId': { $ne: 'u1' },
            'status': 'running',
        });
        expect(update.$set).toEqual({ outcome: { created: 1 } });
        expect(update.$push).toEqual({
            progress,
            reported: { $each: reported },
        });
    });

    it("replaces the area's earlier entry in place when it has one", async () => {
        const updateOne = updateOneReturning(0, 1);
        const repository = new SecurityScanRepository({ updateOne } as any);

        await repository.recordUnit(
            'scan-1',
            progress,
            { outcome: { created: 1 } } as any,
            reported,
        );

        expect(updateOne).toHaveBeenCalledTimes(2);
        const [filter, update] = updateOne.mock.calls[1] as unknown as [
            any,
            any,
        ];
        expect(filter).toEqual({
            '_id': 'scan-1',
            'progress.unitId': 'u1',
            'status': 'running',
        });
        expect(update.$set).toEqual({
            'outcome': { created: 1 },
            'progress.$': progress,
        });
        expect(update.$push).toEqual({ reported: { $each: reported } });
    });

    it('removes a pending area', async () => {
        const updateOne = updateOneReturning(1);
        const repository = new SecurityScanRepository({ updateOne } as any);

        await repository.recordUnit(
            'scan-1',
            { ...progress, state: 'pending' },
            {},
        );

        const [, update] = updateOne.mock.calls[0] as unknown as [any, any];
        expect(update.$pull).toEqual({ progress: { unitId: 'u1' } });
        expect(update.$push).toBeUndefined();
    });

    it('says when nothing matched: the scan is no longer running', async () => {
        const repository = new SecurityScanRepository({
            updateOne: updateOneReturning(0, 0),
        } as any);
        await expect(
            repository.recordUnit('scan-1', progress, {}, reported, 'job-1'),
        ).resolves.toBe(false);

        const pending = new SecurityScanRepository({
            updateOne: updateOneReturning(0),
        } as any);
        await expect(
            pending.recordUnit('scan-1', { ...progress, state: 'pending' }, {}),
        ).resolves.toBe(false);

        const appended = new SecurityScanRepository({
            updateOne: updateOneReturning(1),
        } as any);
        await expect(appended.recordUnit('scan-1', progress, {})).resolves.toBe(
            true,
        );
    });

    it('raises the committed spend field by field, only while the job runs the scan', async () => {
        const updateOne = jest
            .fn()
            .mockReturnValueOnce({ exec: async () => ({ matchedCount: 1 }) })
            .mockReturnValueOnce({ exec: async () => ({ matchedCount: 0 }) });
        const repository = new SecurityScanRepository({ updateOne } as any);
        const committed = {
            usd: 1.5,
            inputTokens: 10_000,
            outputTokens: 2_000,
            requests: 3,
        };

        await repository.raiseCommittedSpend('scan-1', committed, 'job-1');
        await expect(
            repository.raiseCommittedSpend('scan-1', committed, 'job-1'),
        ).rejects.toThrow('no longer run by job job-1');

        const [filter, update] = updateOne.mock.calls[0];
        expect(filter).toEqual(
            expect.objectContaining({ _id: 'scan-1', runningJobId: 'job-1' }),
        );
        // Out-of-order records never lower it.
        expect(update).toEqual({
            $max: {
                'committedSpend.usd': 1.5,
                'committedSpend.inputTokens': 10_000,
                'committedSpend.outputTokens': 2_000,
                'committedSpend.requests': 3,
            },
        });
    });

    it('moves what the scan has spent with it, before any area ends', async () => {
        const updateOne = jest.fn(() => ({
            exec: async () => ({ matchedCount: 1 }),
        }));
        const spend = (usd: number) => ({
            usd,
            inputTokens: 10,
            outputTokens: 2,
            requests: 3,
        });
        await new SecurityScanRepository({
            updateOne,
        } as any).raiseCommittedSpend(
            'scan-1',
            spend(1.5),
            'job-1',
            spend(0.2),
        );
        expect(updateOne.mock.calls).toEqual([
            [
                {
                    _id: 'scan-1',
                    runningJobId: 'job-1',
                    status: { $in: ['queued', 'running'] },
                },
                {
                    $max: {
                        'committedSpend.usd': 1.5,
                        'committedSpend.inputTokens': 10,
                        'committedSpend.outputTokens': 2,
                        'committedSpend.requests': 3,
                        'spend.usd': 0.2,
                        'spend.inputTokens': 10,
                        'spend.outputTokens': 2,
                        'spend.requests': 3,
                    },
                },
            ],
        ]);
    });
});

describe('SecurityScanRepository.findPreviousAgents', () => {
    const repo = { platform: 'github', host: 'github.com', id: '42' };
    const source = (agents?: unknown[], id = '42') => ({
        repository: { id, host: 'github.com' },
        ...(agents && { agents }),
    });
    const query = (docs: unknown[]) => {
        const chain: any = {};
        for (const m of ['find', 'select', 'sort', 'limit', 'lean'])
            chain[m] = jest.fn(() => chain);
        chain.exec = jest.fn(async () => docs);
        return chain;
    };

    it("returns the newest earlier scan that recorded this repository's agents", async () => {
        const chain = query([
            { _id: 'current', createdAt: new Date('2026-12-19T00:00:00Z') },
            {
                _id: 'old-no-agents',
                createdAt: new Date('2026-12-18T00:00:00Z'),
                applicationReport: { sources: [source()] },
            },
            {
                _id: 'linked-only',
                createdAt: new Date('2026-12-17T00:00:00Z'),
                applicationReport: {
                    sources: [source([{ kind: 'skill' }], '7')],
                },
            },
            {
                _id: 'with-agents',
                createdAt: new Date('2026-12-16T00:00:00Z'),
                applicationReport: {
                    sources: [source([{ kind: 'mcp', path: '.mcp.json' }])],
                },
            },
        ]);
        const repository = new SecurityScanRepository(chain);

        await expect(
            repository.findPreviousAgents(
                'org-1',
                repo,
                '2026-12-19T10:00:00Z',
                'current',
            ),
        ).resolves.toEqual({
            scanId: 'with-agents',
            at: '2026-12-16T00:00:00.000Z',
            agents: [{ kind: 'mcp', path: '.mcp.json' }],
            incomplete: false,
        });
        const [filter] = chain.find.mock.calls[0];
        expect(filter).toMatchObject({
            'organizationId': 'org-1',
            'repository.id': '42',
            'createdAt': { $lt: new Date('2026-12-19T10:00:00Z') },
        });
        expect(chain.limit).toHaveBeenCalledWith(20);
    });

    it('returns null when no earlier scan recorded agents', async () => {
        const repository = new SecurityScanRepository(query([]));
        await expect(
            repository.findPreviousAgents(
                'org-1',
                repo,
                '2026-12-19T10:00:00Z',
                'x',
            ),
        ).resolves.toBeNull();
    });
});

describe('SecurityScanRepository look-backs', () => {
    const repo = { platform: 'github', host: 'github.com', id: '42' };
    const query = (docs: unknown[]) => {
        const chain: any = {};
        for (const m of ['find', 'select', 'sort', 'limit', 'lean'])
            chain[m] = jest.fn(() => chain);
        chain.exec = jest.fn(async () => docs);
        return chain;
    };

    it('reads the agent history from a scan backwards, with its scanner and what it capped', async () => {
        const chain = query([
            {
                _id: 'baseline',
                createdAt: new Date('2026-12-19T00:00:00Z'),
                applicationReport: {
                    sources: [
                        {
                            repository: { id: '42', host: 'github.com' },
                            agents: [{ kind: 'mcp' }],
                            agentsScanner: 2,
                            agentCoverage: {
                                instructions: { found: 189, read: 20 },
                            },
                        },
                    ],
                },
            },
            { _id: 'current', createdAt: new Date('2026-12-18T00:00:00Z') },
            {
                _id: 'old',
                createdAt: new Date('2026-12-17T00:00:00Z'),
                analyses: ['supply', 'cloud'],
                applicationReport: { sources: [] },
            },
        ]);
        const repository = new SecurityScanRepository(chain);

        const history = await repository.findAgentHistory(
            'org-1',
            repo,
            '2026-12-19T00:00:00Z',
            'current',
            6,
        );

        expect(history).toEqual([
            {
                scanId: 'baseline',
                at: '2026-12-19T00:00:00.000Z',
                agents: [{ kind: 'mcp' }],
                incomplete: true,
                scanner: 2,
                capped: ['instructions'],
                coverage: { instructions: { found: 189, read: 20 } },
                cut: false,
            },
            {
                scanId: 'old',
                at: '2026-12-17T00:00:00.000Z',
                notSelected: true,
                incomplete: false,
                scanner: 1,
                capped: [],
                cut: false,
            },
        ]);
        // What `notSelected` is read from.
        expect(chain.select).toHaveBeenCalledWith(
            expect.objectContaining({ analyses: 1 }),
        );
        const [filter] = chain.find.mock.calls[0];
        expect(filter).toMatchObject({
            status: 'completed',
            createdAt: { $lte: new Date('2026-12-19T00:00:00Z') },
        });
    });

    it('reads up to the limit of completed reports before a scan, newest first', async () => {
        const chain = query([
            {
                _id: 'a',
                createdAt: new Date('2026-12-10T00:00:00Z'),
                analyses: ['supply'],
                applicationReport: { sources: [] },
            },
        ]);
        const repository = new SecurityScanRepository(chain);

        await expect(
            repository.findEarlierReports(
                'org-1',
                repo,
                '2026-12-12T00:00:00Z',
                5,
            ),
        ).resolves.toEqual([
            {
                scanId: 'a',
                at: '2026-12-10T00:00:00.000Z',
                analyses: ['supply'],
                report: { sources: [] },
            },
        ]);
        expect(chain.limit).toHaveBeenCalledWith(5);
        expect(chain.find.mock.calls[0][0]).toMatchObject({
            createdAt: { $lt: new Date('2026-12-12T00:00:00Z') },
        });
    });
});

describe('the counts of an earlier report', () => {
    // A field left out of the read makes the area look unread, so what
    // changed in it is never reported.
    it('reads every field the comparison looks at', async () => {
        const chain: any = {};
        for (const m of ['findOne', 'select', 'sort', 'lean'])
            chain[m] = jest.fn(() => chain);
        chain.exec = jest.fn(async () => null);
        await new SecurityScanRepository(chain).findPreviousReport(
            'org-1',
            { platform: 'github', host: 'github.com', id: '42' },
            '2026-12-12T00:00:00Z',
            'x',
        );
        const fields = Object.keys(chain.select.mock.calls[0][0]);

        const read = new Set<string>();
        const watch = <T extends object>(value: T, at: string): T =>
            new Proxy(value, {
                get: (target, key) => {
                    if (typeof key === 'string') read.add(at + key);
                    return Reflect.get(target, key);
                },
            });
        const repository = { id: '42', host: 'github.com' };
        reportCounts(
            {
                catalog: true,
                sources: [watch({ repository }, 'sources.')],
                accounts: [
                    watch(
                        {
                            connectionId: 'c',
                            name: 'Prod',
                            status: 'read',
                            total: 0,
                        },
                        'accounts.',
                    ),
                ],
            },
            repository,
        );

        expect(read.size).toBeGreaterThan(10);
        expect(
            [...read].filter(
                (key) =>
                    !fields.some((f) =>
                        (f + '.').startsWith('applicationReport.' + key + '.'),
                    ),
            ),
        ).toEqual([]);
    });
});

describe('SecurityScanRepository cloud progress', () => {
    it('writes one entry per connection to an active scan only', async () => {
        const updateOne = jest.fn().mockReturnValue({ exec: async () => ({}) });
        const repository = new SecurityScanRepository({ updateOne } as any);
        const entry = {
            connectionId: 'c_1',
            name: 'Prod',
            status: 'failed' as const,
            cause: 'expired' as const,
            at: 'now',
        };
        await repository.recordCloudAccount('scan-1', 'job-1', entry);
        const [filter, pipeline, options] = updateOne.mock.calls[0];
        expect(filter).toEqual({
            _id: 'scan-1',
            status: { $in: ['queued', 'running'] },
            // A worker that lost the scan writes over no other's progress.
            runningJobId: 'job-1',
        });
        // Mongoose refuses a pipeline update without it, and the caller
        // swallows the refusal.
        expect(options).toEqual({ updatePipeline: true });
        // The same connection replaces its entry; the value goes in as data.
        const json = JSON.stringify(pipeline);
        expect(json).toContain('$concatArrays');
        expect(json).toContain('$literal');
    });

    it('returns the progress for a running scan and drops it once the scan ended', async () => {
        const doc = (status: string) => ({
            _doc: {
                _id: { toString: () => 'x' },
                status,
                cloudProgress: [{ connectionId: 'c_1', name: 'Prod' }],
            },
        });
        const repository = new SecurityScanRepository({
            findById: (id: string) => ({
                exec: async () => doc(id),
            }),
        } as any);
        expect(
            (await repository.findById('running'))?.cloudProgress,
        ).toHaveLength(1);
        expect(
            (await repository.findById('completed'))?.cloudProgress,
        ).toBeUndefined();
    });
});

describe('SecurityScanRepository.findById', () => {
    const stored = {
        _id: '6650a1b2c3d4e5f6a7b8c9d0',
        organizationId: 'org-1',
        applicationReport: { sources: [] },
    };
    const model = () => ({
        findById: jest.fn(() => ({ exec: async () => ({ _doc: stored }) })),
    });

    it('leaves units, progress and the data manifest out of a report-only read', async () => {
        const m = model();
        const scan = await new SecurityScanRepository(m as any).findById(
            stored._id,
            { reportOnly: true },
        );
        expect(m.findById).toHaveBeenCalledWith(stored._id, {
            units: 0,
            progress: 0,
            dataManifest: 0,
        });
        expect(scan?.applicationReport).toEqual({ sources: [] });
    });

    it('reads the whole document by default', async () => {
        const m = model();
        await new SecurityScanRepository(m as any).findById(stored._id);
        expect(m.findById).toHaveBeenCalledWith(stored._id);
    });
});

describe('SecurityScanRepository, one repository of many', () => {
    const visible = [{ platform: 'GITHUB', host: 'github.com', id: '1' }];

    it('narrows the list to it without widening what the caller may see', async () => {
        const chain: any = {};
        for (const step of ['find', 'select', 'sort', 'limit', 'lean'])
            chain[step] = jest.fn(() => chain);
        chain.exec = jest.fn(async () => []);
        const repository = new SecurityScanRepository(chain);
        await repository.findRecent('org', visible, 20, {
            id: '2',
            platform: 'GITHUB',
        });
        expect(chain.find.mock.calls[0][0]).toMatchObject({
            'organizationId': 'org',
            'repository.id': '2',
            'repository.platform': 'GITHUB',
            '$or': [expect.objectContaining({ 'repository.id': '1' })],
        });
    });

    it('lists every scanned repository the caller may see, and none without access', async () => {
        const aggregate = jest.fn((_pipeline: any[]) => ({
            exec: async () => [
                {
                    _id: { platform: 'GITHUB', host: 'github.com', id: '1' },
                    name: 'api',
                    fullName: 'acme/api',
                },
            ],
        }));
        const repository = new SecurityScanRepository({ aggregate } as any);
        await expect(
            repository.findScannedRepositories('org', []),
        ).resolves.toEqual([]);
        expect(aggregate).not.toHaveBeenCalled();
        await expect(
            repository.findScannedRepositories('org', visible),
        ).resolves.toEqual([
            { ...visible[0], name: 'api', fullName: 'acme/api' },
        ]);
        expect(aggregate.mock.calls[0][0][0].$match).toMatchObject({
            organizationId: 'org',
            $or: [expect.objectContaining({ 'repository.id': '1' })],
        });
    });

    it("leaves out the scans of the team's cloud accounts unless they are asked for", async () => {
        const chain: any = {};
        for (const step of ['find', 'select', 'sort', 'limit', 'lean'])
            chain[step] = jest.fn(() => chain);
        chain.exec = jest.fn(async () => []);
        const repository = new SecurityScanRepository(chain);
        const cloud = { 'repository.platform': 'cloud' };
        const only = { id: 'cloud-t', platform: 'cloud' };
        const asked = async (...rest: [any, boolean?]) => {
            await repository.findRecent('org', rest[0], 20, only, rest[1]);
            return chain.find.mock.calls.at(-1)[0];
        };
        // Naming the target does not bring them back.
        expect(await asked(undefined)).toMatchObject({
            ...cloud,
            $nor: [cloud],
        });
        expect((await asked(visible)).$or).toHaveLength(1);
        const all = await asked(undefined, true);
        expect(all).toMatchObject(cloud);
        expect(all).not.toHaveProperty('$nor');
        expect((await asked([], true)).$or).toEqual([cloud]);
    });

    it('takes the package check from the last scan that listed the packages', async () => {
        const chain: any = {};
        for (const step of ['findOne', 'select', 'sort', 'lean'])
            chain[step] = jest.fn(() => chain);
        const cloud = {
            _id: 'cloud-only',
            analyses: ['cloud'],
            readGaps: ['cloud'],
            applicationReport: { sources: [] },
        };
        const evidence = (...docs: unknown[]) => {
            chain.exec = jest.fn(async () => docs.shift() ?? null);
            return new SecurityScanRepository(chain).findLatestContextEvidence(
                'org',
                visible[0],
            );
        };
        expect(await evidence(cloud, null)).toMatchObject({
            uuid: 'cloud-only',
            packagesRead: false,
            readGaps: ['cloud'],
        });
        expect(
            await evidence(cloud, {
                _id: 'supply',
                readGaps: ['files'],
                applicationReport: {
                    sources: [{ packages: [{}], advisoriesChecked: false }],
                },
            }),
        ).toMatchObject({
            uuid: 'cloud-only',
            packagesRead: true,
            readGaps: ['cloud', 'alerts-off'],
        });
        expect(chain.findOne.mock.calls.at(-2)[0]).toMatchObject({
            'organizationId': 'org',
            'repository.id': '1',
            'analyses': 'supply',
        });
        const whole = await evidence({
            _id: 'whole',
            analyses: ['supply', 'infrastructure'],
            applicationReport: { sources: [] },
        });
        expect(whole).toMatchObject({ packagesRead: true, readGaps: [] });
        // One more, for the last scan that read the cloud.
        expect(chain.exec).toHaveBeenCalledTimes(2);
    });

    it('keeps the active keys and agent risks of the last scan that looked for them', async () => {
        const chain: any = {};
        for (const step of ['findOne', 'select', 'sort', 'lean'])
            chain[step] = jest.fn(() => chain);
        const docs: unknown[] = [
            {
                _id: 'packages-only',
                analyses: ['supply'],
                applicationReport: {
                    sources: [{ packages: [], secretRisks: [] }],
                },
            },
            {
                _id: 'earlier',
                applicationReport: {
                    sources: [
                        {
                            secretRisks: [{ key: { state: 'active' } }],
                            agentRisks: [
                                { severity: 'high' },
                                { severity: 'low' },
                            ],
                        },
                    ],
                },
            },
        ];
        chain.exec = jest.fn(async () => docs.shift() ?? null);
        await expect(
            new SecurityScanRepository(chain).findLatestContextEvidence(
                'org',
                visible[0],
            ),
        ).resolves.toMatchObject({
            uuid: 'packages-only',
            liveKeys: 1,
            agentHigh: 1,
        });
        expect(chain.findOne.mock.calls.at(-2)[0]).toMatchObject({
            'organizationId': 'org',
            'repository.platform': visible[0].platform,
            'repository.host': visible[0].host,
            'repository.id': '1',
            'status': 'completed',
            'analyses': 'infrastructure',
        });
    });

    it('keeps an account the last cloud read could not open, and leaves out what a linked repository holds', async () => {
        const risky = {
            secretRisks: [{ key: { state: 'active' } }],
            agentRisks: [{ severity: 'critical' }],
        };
        const docs: unknown[] = [
            {
                _id: 'code-only',
                analyses: ['code', 'infrastructure'],
                applicationReport: {
                    sources: [
                        { repository: visible[0], ...risky },
                        {
                            repository: { ...visible[0], id: 'linked' },
                            ...risky,
                        },
                    ],
                },
            },
            null,
            {
                _id: 'cloud',
                applicationReport: {
                    accounts: [{ status: 'failed' }, { status: 'read' }],
                },
            },
        ];
        const chain: any = {};
        for (const step of ['findOne', 'select', 'sort', 'lean'])
            chain[step] = jest.fn(() => chain);
        chain.exec = jest.fn(async () => docs.shift() ?? null);
        await expect(
            new SecurityScanRepository(chain).findLatestContextEvidence(
                'org',
                visible[0],
            ),
        ).resolves.toMatchObject({
            uuid: 'code-only',
            liveKeys: 1,
            agentHigh: 1,
            failedAccounts: 1,
        });
        expect(chain.findOne.mock.lastCall[0]).toMatchObject({
            'organizationId': 'org',
            'repository.platform': visible[0].platform,
            'repository.host': visible[0].host,
            'repository.id': '1',
            'status': 'completed',
            'analyses': 'cloud',
        });
    });
});
