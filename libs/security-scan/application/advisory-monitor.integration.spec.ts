import mongoose from 'mongoose';
import { resolveMongoTestGate } from '../../../test/integration/mongo-test-uri';
import { AdvisoryMonitorSchema } from '../infrastructure/advisory-monitor.model';
import { SecurityScanSchema } from '../infrastructure/security-scan.model';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import { monitorKey } from '../domain/advisory-monitor-key';
import type { AdvisoryChange } from '../domain/advisory-changes';
import type { PackageAlert } from '../domain/advisory-details';
import { AdvisoryMonitor } from './advisory-monitor';
import { exploitedList } from './exploited-list';

const gate = resolveMongoTestGate('kodus_test', false);
(gate.shouldSkip ? describe.skip : describe)(
    'AdvisoryMonitor with MongoDB',
    () => {
        const db = mongoose.createConnection();
        const monitors = db.model('AdvisoryMonitor', AdvisoryMonitorSchema);
        const scans = db.model('Scan', SecurityScanSchema);
        beforeAll(() =>
            db
                .openUri(gate.mongoUri, { dbName: 'kodus_advisory_monitor_it' })
                .then(() => undefined),
        );
        afterAll(async () => {
            await db.dropDatabase();
            await db.close();
        });
        afterEach(() => jest.restoreAllMocks());
        it('baselines, refreshes once across replicas, preserves results on failure and stops on opt-out', async () => {
            const repository = {
                platform: 'github',
                host: 'github.com',
                id: '123',
                fullName: 'example/fixture',
            };
            const pkg = {
                name: 'test-fixture',
                version: '1.0.0',
                parent: 'private',
                path: 'private',
            };
            const source = { repository, packages: [pkg], partial: false };
            const scan = {
                organizationId: 'org',
                teamId: 'team',
                repository,
                status: 'completed',
                analyses: ['supply'],
                applicationReport: {
                    sources: [
                        {
                            ...source,
                            repository: { ...repository, id: 'linked' },
                            packages: [],
                        },
                        source,
                    ],
                },
                createdAt: new Date(),
            };
            const { insertedId } = await scans.collection.insertOne(scan);
            const input = {
                ...scan,
                uuid: String(insertedId),
            } as unknown as SecurityScanRecord;
            const emit = jest.fn();
            const scope = jest.fn().mockResolvedValue([repository]);
            const service = new AdvisoryMonitor(
                monitors,
                scans,
                { isEnabledFor: async () => true } as any,
                { scope } as any,
                { repositoryKeyOf: async () => repository } as any,
                { emit } as any,
            );
            const fetchMock = jest.spyOn(globalThis, 'fetch');
            let listed = ['OLD'];
            // The batch query lists IDs; each advisory is then read by its ID.
            fetchMock.mockImplementation(async (url) =>
                String(url).includes('querybatch')
                    ? Response.json({
                          results: [{ vulns: listed.map((id) => ({ id })) }],
                      })
                    : Response.json({
                          id: decodeURIComponent(String(url).split('/').pop()!),
                          database_specific: { severity: 'HIGH' },
                      }),
            );
            const batches = () =>
                fetchMock.mock.calls.filter((c) =>
                    String(c[0]).includes('querybatch'),
                ).length;
            const tick = async () => {
                await monitors.updateMany(
                    {},
                    { $set: { nextCheck: new Date(0) } },
                );
                await Promise.all([service.runDue(), service.runDue()]);
            };
            // Before any answer, nothing is sent and nobody is told.
            expect(await service.settings(input)).toEqual({
                check: false,
                alerts: false,
            });
            expect(
                await service.configure(input, 'user', { alerts: true }),
            ).toEqual({ check: true, alerts: true });
            expect(batches()).toBe(0);
            await service.runDue();
            expect(await service.status(input)).toMatchObject({
                enabled: true,
                alerts: true,
                tracked: 1,
                failed: false,
            });
            expect(emit).not.toHaveBeenCalled();
            listed = ['OLD', 'NEW-A', 'NEW-B'];
            expect(
                await service.status({ ...input, organizationId: 'other' }),
            ).toEqual({ enabled: false });
            await tick();
            expect(batches()).toBe(2);
            expect(emit).toHaveBeenCalledWith(
                expect.objectContaining({
                    recipients: { kind: 'user', userId: 'user' },
                    payload: expect.objectContaining({
                        count: 2,
                        scanId: input.uuid,
                    }),
                }),
            );
            await tick();
            expect(emit).toHaveBeenCalledTimes(1);
            fetchMock.mockRejectedValueOnce(new Error('outage'));
            await tick();
            expect(await service.status(input)).toMatchObject({
                failed: true,
                packages: [
                    {
                        urgency: 'now',
                        advisories: [
                            { id: 'NEW-A', severity: 'high' },
                            { id: 'NEW-B', severity: 'high' },
                            { id: 'OLD', severity: 'high' },
                        ],
                    },
                ],
                prompt: expect.stringContaining('NEW-A'),
            });
            scope.mockResolvedValueOnce([]);
            await tick();
            expect(batches()).toBe(4);
            const next = await scans.collection.insertOne({
                ...scan,
                _id: new mongoose.Types.ObjectId(),
                createdAt: new Date(Date.now() + 1000),
            });
            await tick();
            expect(await service.status(input)).toMatchObject({
                otherScan: true,
            });
            expect(
                await service.status({
                    ...input,
                    uuid: String(next.insertedId),
                }),
            ).toMatchObject({ failed: false, tracked: 1 });
            await service.configure(input, 'user', { check: false });
            await tick();
            expect(batches()).toBe(5);
            expect(await service.status(input)).toEqual({ enabled: false });
        });

        it('alerts once when attackers start to use a known advisory, and keeps the mark through an outage', async () => {
            const repository = {
                platform: 'github',
                host: 'github.com',
                id: '456',
                fullName: 'example/attacked',
            };
            const scan = {
                organizationId: 'org-2',
                teamId: 'team',
                repository,
                status: 'completed',
                analyses: ['supply'],
                applicationReport: {
                    sources: [
                        {
                            repository,
                            packages: [
                                {
                                    name: 'test-fixture',
                                    version: '1.0.0',
                                    parent: 'root',
                                    path: 'package-lock.json',
                                },
                            ],
                            partial: false,
                        },
                    ],
                },
                createdAt: new Date(),
            };
            const { insertedId } = await scans.collection.insertOne(scan);
            const input = {
                ...scan,
                uuid: String(insertedId),
            } as unknown as SecurityScanRecord;
            const emit = jest.fn();
            const service = new AdvisoryMonitor(
                monitors,
                scans,
                { isEnabledFor: async () => true } as any,
                { scope: async () => [repository] } as any,
                { repositoryKeyOf: async () => repository } as any,
                { emit } as any,
            );
            jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) =>
                Response.json(
                    String(url).includes('querybatch')
                        ? { results: [{ vulns: [{ id: 'GHSA-low' }] }] }
                        : {
                              id: 'GHSA-low',
                              aliases: ['CVE-2026-1111'],
                              database_specific: { severity: 'LOW' },
                          },
                ),
            );
            const read = jest.spyOn(exploitedList, 'read');
            const tick = async () => {
                await monitors.updateMany(
                    {},
                    { $set: { nextCheck: new Date(0) } },
                );
                await service.runDue();
            };
            // Never read: said, and the check still succeeds.
            read.mockResolvedValue(undefined);
            await service.configure(input, 'user', { alerts: true });
            expect(await service.checkNow(input, 'user')).toMatchObject({
                failed: false,
                exploitedUnread: true,
                packages: [{ urgency: 'later' }],
            });
            read.mockResolvedValue(new Map([['CVE-2026-9', '2026-01-01']]));
            await tick();
            expect(await service.status(input)).not.toHaveProperty(
                'exploitedUnread',
            );
            expect(emit).not.toHaveBeenCalled();
            read.mockResolvedValue(new Map([['CVE-2026-1111', '2026-01-02']]));
            await tick();
            await tick();
            expect(emit).toHaveBeenCalledTimes(1);
            expect(emit).toHaveBeenCalledWith(
                expect.objectContaining({
                    payload: expect.objectContaining({
                        count: 1,
                        attacked: 1,
                        ids: ['GHSA-low'],
                    }),
                }),
            );
            read.mockResolvedValue(undefined);
            await tick();
            expect(await service.status(input)).toMatchObject({
                failed: false,
                packages: [{ urgency: 'now', exploited: true }],
            });
            expect(emit).toHaveBeenCalledTimes(1);
            // Alerts off: a newly attacked one is marked, and nobody is told.
            await service.configure(input, 'user', { alerts: false });
            read.mockResolvedValue(new Map());
            await service.checkNow(input, 'user');
            read.mockResolvedValue(new Map([['CVE-2026-1111', '2026-01-02']]));
            expect(await service.checkNow(input, 'user')).toMatchObject({
                alerts: false,
                packages: [{ urgency: 'now', exploited: true }],
            });
            expect(emit).toHaveBeenCalledTimes(1);
        });

        it('with the check on and the alerts off, looks packages up only when asked and tells nobody', async () => {
            await scans.deleteMany({});
            await monitors.deleteMany({});
            const repository = {
                platform: 'github',
                host: 'github.com',
                id: '77',
                fullName: 'example/asked',
                defaultBranch: '',
            };
            const target = {
                organizationId: 'org',
                teamId: 'team',
                repository: repository as SecurityScanRecord['repository'],
            };
            const emit = jest.fn();
            const service = new AdvisoryMonitor(
                monitors,
                scans,
                { isEnabledFor: async () => true } as any,
                { scope: async () => [repository] } as any,
                { repositoryKeyOf: async () => repository } as any,
                { emit } as any,
            );
            let listed = ['OLD'];
            const fetchMock = jest
                .spyOn(globalThis, 'fetch')
                .mockImplementation(async (url) =>
                    String(url).includes('querybatch')
                        ? Response.json({
                              results: [
                                  { vulns: listed.map((id) => ({ id })) },
                              ],
                          })
                        : Response.json({
                              id: String(url).split('/').pop()!,
                              database_specific: { severity: 'HIGH' },
                          }),
                );
            const batches = () =>
                fetchMock.mock.calls.filter((c) =>
                    String(c[0]).includes('querybatch'),
                ).length;

            // Saved before the first scan, as the dialog does.
            expect(
                await service.configure(target, 'user', { check: true }),
            ).toEqual({ check: true, alerts: false });
            await service.runDue();
            expect(batches()).toBe(0);
            await expect(
                service.configure(target, 'user', {
                    check: false,
                    alerts: true,
                }),
            ).rejects.toThrow('Alerts need');

            const scan = {
                ...target,
                repository: { ...repository, defaultBranch: 'trunk' },
                // Its packages were listed before the code used the limit up.
                status: 'stopped_by_budget',
                analyses: ['supply'],
                applicationReport: {
                    sources: [
                        {
                            repository,
                            packages: [
                                {
                                    name: 'a',
                                    version: '1.0.0',
                                    parent: 'root',
                                    path: 'package-lock.json',
                                },
                            ],
                            partial: false,
                        },
                    ],
                },
                createdAt: new Date(),
            };
            const { insertedId } = await scans.collection.insertOne(scan);
            const input = {
                ...scan,
                uuid: String(insertedId),
            } as unknown as SecurityScanRecord;
            expect(await service.checkNow(input, 'user')).toMatchObject({
                enabled: true,
                alerts: false,
                tracked: 1,
            });
            expect(batches()).toBe(1);
            // The branch comes from the scan: the setting had none.
            expect((await monitors.findOne())?.repository.defaultBranch).toBe(
                'trunk',
            );
            // Nothing repeats by itself, and a new advisory tells nobody.
            await service.runDue();
            expect(batches()).toBe(1);
            listed = ['OLD', 'NEW'];
            await service.checkNow(input, 'user');
            expect(batches()).toBe(2);
            expect(emit).not.toHaveBeenCalled();
            // A failure is not retried on its own either.
            fetchMock.mockRejectedValueOnce(new Error('outage'));
            expect(await service.checkNow(input, 'user')).toMatchObject({
                failed: true,
            });
            const asked = batches();
            await service.runDue();
            expect(batches()).toBe(asked);

            // Alerts on: due at once. Off again: the check stays allowed.
            await service.configure(target, 'user', { alerts: true });
            await service.runDue();
            expect(batches()).toBe(asked + 1);
            expect(
                await service.configure(target, 'user', { alerts: false }),
            ).toEqual({ check: true, alerts: false });
            await service.runDue();
            expect(batches()).toBe(asked + 1);
        });

        it('keeps the alerts on for a record saved before they were a choice of their own', async () => {
            await monitors.deleteMany({});
            const target = {
                organizationId: 'org',
                teamId: 'team',
                repository: {
                    platform: 'github',
                    host: 'github.com',
                    id: '88',
                } as SecurityScanRecord['repository'],
            };
            const service = new AdvisoryMonitor(
                monitors,
                scans,
                {} as any,
                {} as any,
                {} as any,
                {} as any,
            );
            await monitors.collection.insertOne({
                _id: monitorKey(target) as never,
                ...target,
                userId: 'user',
                nextCheck: new Date(0),
            });
            expect(await service.settings(target)).toEqual({
                check: true,
                alerts: true,
            });
        });

        it('reads an advisory again when OSV changes it, says what moved, and never drops one in silence', async () => {
            await Promise.all([monitors.deleteMany({}), scans.deleteMany({})]);
            const repository = {
                platform: 'github',
                host: 'github.com',
                id: '321',
                fullName: 'example/changes',
            };
            const { insertedId } = await scans.collection.insertOne({
                organizationId: 'org',
                teamId: 'team',
                repository,
                status: 'completed',
                analyses: ['supply'],
                applicationReport: {
                    sources: [
                        {
                            repository,
                            packages: [
                                {
                                    name: 'test-fixture',
                                    version: '1.0.0',
                                    parent: 'root',
                                    path: 'package-lock.json',
                                },
                            ],
                            partial: false,
                        },
                    ],
                },
                createdAt: new Date(),
            });
            const input = {
                organizationId: 'org',
                teamId: 'team',
                repository,
                analyses: ['supply'],
                uuid: String(insertedId),
            } as unknown as SecurityScanRecord;
            const emit = jest.fn();
            const service = new AdvisoryMonitor(
                monitors,
                scans,
                { isEnabledFor: async () => true } as any,
                { scope: async () => [repository] } as any,
                { repositoryKeyOf: async () => repository } as any,
                { emit } as any,
            );
            type Entry = {
                modified: string;
                severity: string;
                withdrawn?: string;
            };
            const osv: Record<string, Entry> = {
                'ID-1': { modified: '1', severity: 'HIGH' },
                'ID-2': { modified: '1', severity: 'LOW' },
            };
            let unreadable = '';
            const reads: string[] = [];
            jest.spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
                if (String(url).includes('querybatch'))
                    return Response.json({
                        results: [
                            {
                                // As OSV answers: no withdrawn ones.
                                vulns: Object.entries(osv)
                                    .filter(([, e]) => !e.withdrawn)
                                    .map(([id, { modified }]) => ({
                                        id,
                                        modified,
                                    })),
                            },
                        ],
                    });
                const id = String(url).split('/').pop()!;
                if (!osv[id] || id === unreadable)
                    return new Response('', { status: 503 });
                reads.push(id);
                return Response.json({
                    id,
                    ...(osv[id].withdrawn
                        ? { withdrawn: osv[id].withdrawn }
                        : {}),
                    database_specific: { severity: osv[id].severity },
                });
            });
            const check = async () => {
                reads.length = 0;
                await monitors.updateMany(
                    {},
                    { $set: { nextCheck: new Date(0) } },
                );
                await service.runDue();
                return (await service.status(input)) as {
                    packages?: PackageAlert[];
                    changes?: AdvisoryChange[];
                };
            };
            await service.configure(input, 'user', { alerts: true });
            await service.runDue();
            expect((await check()).changes).toBeUndefined();
            expect(reads).toEqual([]);

            // Down, but not readable yet: the last answer stays.
            osv['ID-1'] = { modified: '2', severity: 'LOW' };
            unreadable = 'ID-1';
            expect((await check()).packages![0].urgency).toBe('now');
            unreadable = '';
            const lowered = await check();
            expect(reads).toEqual(['ID-1']);
            expect(lowered.packages![0].urgency).toBe('later');
            expect(lowered.changes).toMatchObject([
                { id: 'ID-1', kind: 'severity', from: 'high', to: 'low' },
            ]);
            expect(emit).not.toHaveBeenCalled();

            // Up to what asks to be acted on: someone is told, once.
            osv['ID-2'] = { modified: '2', severity: 'CRITICAL' };
            await check();
            await check();
            expect(emit).toHaveBeenCalledTimes(1);
            expect(emit.mock.calls[0][0].payload).toMatchObject({
                count: 1,
                ids: ['ID-2'],
            });

            // Withdrawn: OSV stops listing it, and the page says why.
            osv['ID-2'].withdrawn = '2026-01-01T00:00:00Z';
            const withdrawn = await check();
            expect(withdrawn.packages![0].advisories.map((a) => a.id)).toEqual([
                'ID-1',
            ]);
            expect(withdrawn.changes![0]).toMatchObject({
                id: 'ID-2',
                kind: 'withdrawn',
            });
            // Said once, and listed again it is back.
            const { changes } = await check();
            expect(changes!.filter((c) => c.kind === 'withdrawn')).toHaveLength(
                1,
            );
            delete osv['ID-2'].withdrawn;
            expect(
                (await check()).packages![0].advisories.map((a) => a.id),
            ).toContain('ID-2');
            expect(emit).toHaveBeenCalledTimes(2);
        });
    },
);
