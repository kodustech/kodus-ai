import mongoose from 'mongoose';
import { resolveMongoTestGate } from '../../../test/integration/mongo-test-uri';
import { AdvisoryMonitorSchema } from '../infrastructure/advisory-monitor.model';
import { SecurityScanSchema } from '../infrastructure/security-scan.model';
import type { SecurityScanRecord } from '../domain/security-scan.types';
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
            expect(await service.configure(input, 'user', true)).toMatchObject({
                enabled: true,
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
            await service.configure(input, 'user', false);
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
            expect(await service.configure(input, 'user', true)).toMatchObject({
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
        });
    },
);
