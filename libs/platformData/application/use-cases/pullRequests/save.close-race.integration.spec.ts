/**
 * A push followed by a quick merge: GitHub sends `synchronize` and then
 * `closed` seconds apart, and the webhook queue runs both at once. The
 * synchronize save fetches the PR's files and commits first, so it writes
 * last, with the `open` state its payload carried when it was sent.
 *
 * Runs the real save path (SavePullRequestUseCase -> PullRequestsService ->
 * PullRequestsRepository) against a REAL MongoDB.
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

const gate = resolveMongoTestGate('kodus_test', false);
const TEST_DB = 'kodus_pr_close_race_it';
const ORG = 'org-close-race-it';

const payload = (
    action: string,
    state: { state: 'open' | 'closed'; merged?: boolean },
) => ({
    action,
    repository: {
        id: 4343,
        name: 'repo-race',
        full_name: 'acme/repo-race',
        html_url: 'https://github.com/acme/repo-race',
    },
    pull_request: {
        number: 9,
        title: 'Push then merge',
        state: state.state,
        merged: state.merged ?? false,
        closed_at: state.state === 'closed' ? '2026-12-09T13:00:05Z' : null,
        merged_at: state.merged ? '2026-12-09T13:00:05Z' : null,
        user: { login: 'dev', id: 1 },
        requested_reviewers: [],
        assignees: [],
        head: {
            ref: 'feat',
            sha: 'head-sha',
            repo: { full_name: 'acme/repo-race' },
        },
        base: {
            ref: 'main',
            sha: 'base-sha',
            repo: { full_name: 'acme/repo-race' },
        },
        html_url: 'https://github.com/acme/repo-race/pull/9',
    },
});

const file = {
    filename: 'src/a.ts',
    sha: 'sha-a',
    status: 'modified',
    additions: 1,
    deletions: 1,
    changes: 2,
    patch: '@@ -1 +1 @@\n-a\n+b\n',
};

let connection: Connection | null = null;
let available = false;

(gate.shouldSkip ? describe.skip : describe)(
    'a merge saved while a synchronize save is in flight (real MongoDB)',
    () => {
        let model: Model<PullRequestsModel>;
        let useCase: SavePullRequestUseCase;
        // Holds the synchronize's file fetch until the test lets it go.
        let releaseFiles: () => void = () => undefined;
        let filesFetched: Promise<void> = Promise.resolve();
        // What the provider answers when the save asks for the PR's state.
        let providerState: string | undefined;
        let providerCalls = 0;
        // Holds the next save on its user lookups, after it read the stored
        // PR, until the test lets it go.
        let holdNextLookup: Promise<void> | null = null;
        let lookupReached: () => void = () => undefined;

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

            const codeManagement = new Proxy(
                {
                    getFilesByPullRequestId: async () => {
                        await filesFetched;
                        return [file];
                    },
                    getCommitsForPullRequestForCodeReview: async () => [],
                    getPullRequest: async () => {
                        providerCalls += 1;
                        return providerState ? { state: providerState } : null;
                    },
                } as Record<string, unknown>,
                {
                    get: (target, key: string) =>
                        Object.hasOwn(target, key)
                            ? target[key]
                            : async () => undefined,
                },
            );
            const service = new PullRequestsService(
                new PullRequestsRepository(model as any) as any,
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
            );
            const extractUser = (service as any).extractUser.bind(service);
            (service as any).extractUser = async (...args: unknown[]) => {
                const hold = holdNextLookup;
                holdNextLookup = null;
                if (hold) {
                    lookupReached();
                    await hold;
                }
                return extractUser(...args);
            };
            for (const target of [service, useCase] as any[]) {
                target.logger = { log() {}, warn() {}, error() {}, debug() {} };
            }
        }, 30_000);

        beforeEach(async () => {
            await model.deleteMany({});
            filesFetched = Promise.resolve();
            providerState = undefined;
            providerCalls = 0;
            holdNextLookup = null;
        });

        afterAll(async () => {
            if (connection) {
                if (available) await connection.dropDatabase();
                await connection.close();
            }
        });

        const save = (body: ReturnType<typeof payload>) =>
            useCase.execute({
                payload: body,
                platformType: PlatformType.GITHUB,
                event: 'pull_request',
                organizationAndTeamData: {
                    organizationId: ORG,
                    teamId: 'team-it',
                },
            });

        const stored = () =>
            model.collection.findOne({ organizationId: ORG, number: 9 });

        /**
         * Starts `waiting`, lets `meanwhile` run while it is held on its user
         * lookups (after it read the stored PR), then lets it finish.
         */
        const saveWhileHeld = async (
            waiting: ReturnType<typeof payload>,
            meanwhile: () => Promise<void>,
        ) => {
            let release: () => void = () => undefined;
            holdNextLookup = new Promise((resolve) => {
                release = resolve;
            });
            const reached = new Promise<void>((resolve) => {
                lookupReached = resolve;
            });
            const held = save(waiting);
            await reached;
            await meanwhile();
            release();
            await held;
        };

        it('keeps the merge when the synchronize sent before it writes after it', async () => {
            await save(payload('opened', { state: 'open' }));
            expect((await stored())?.status).toBe('open');

            filesFetched = new Promise((resolve) => {
                releaseFiles = resolve;
            });
            const synchronize = save(payload('synchronize', { state: 'open' }));
            await save(payload('closed', { state: 'closed', merged: true }));
            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
            });

            releaseFiles();
            await synchronize;

            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:05Z',
            });
        });

        it('opens a closed PR again on reopen', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed' }));
            expect((await stored())?.status).toBe('closed');

            providerState = 'open';
            await save(payload('reopened', { state: 'open' }));

            expect(await stored()).toMatchObject({
                status: 'open',
                merged: false,
            });
        });

        it('keeps the merge when a reopen sent before it lands after it', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed', merged: true }));

            providerState = 'merged';
            await save(payload('reopened', { state: 'open' }));

            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
            });
        });

        it('keeps a reopened PR open when its close is saved after the reopen', async () => {
            await save(payload('opened', { state: 'open' }));

            providerState = 'open';
            await save(payload('closed', { state: 'closed' }));

            expect(await stored()).toMatchObject({
                status: 'open',
                merged: false,
            });
        });

        it('writes a close the provider cannot confirm either way', async () => {
            await save(payload('opened', { state: 'open' }));

            providerState = undefined;
            await save(payload('closed', { state: 'closed' }));

            expect((await stored())?.status).toBe('closed');
        });

        it('writes an explicit reopen the provider cannot confirm', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed' }));

            providerState = undefined;
            await save(payload('reopened', { state: 'open' }));

            expect((await stored())?.status).toBe('open');
        });

        it('keeps a close when a synchronize cannot be confirmed', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed' }));

            providerState = undefined;
            await save(payload('synchronize', { state: 'open' }));

            expect((await stored())?.status).toBe('closed');
        });

        it('never reopens a merge, and does not ask the provider', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed', merged: true }));
            providerCalls = 0;

            providerState = 'open';
            await save(payload('reopened', { state: 'open' }));

            expect(providerCalls).toBe(0);
            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
            });
        });

        it('keeps the merge and its date when a later event on the merged PR carries neither', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed', merged: true }));

            const later = payload('assigned', { state: 'closed' });
            later.pull_request.closed_at = null;
            await save(later);

            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:05Z',
            });
        });

        it('opens a stored close again when the provider says the PR is open (no reopen event)', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed' }));

            providerState = 'closed';
            await save(payload('synchronize', { state: 'open' }));
            expect((await stored())?.status).toBe('closed');

            providerState = 'open';
            await save(payload('synchronize', { state: 'open' }));
            expect((await stored())?.status).toBe('open');
        });

        it('keeps a merge stored while a late close waited on its lookups', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed' }));

            await saveWhileHeld(
                payload('closed', { state: 'closed' }),
                async () => {
                    providerState = 'open';
                    await save(payload('reopened', { state: 'open' }));
                    const merge = payload('closed', {
                        state: 'closed',
                        merged: true,
                    });
                    merge.pull_request.closed_at = '2026-12-10T09:00:00Z';
                    merge.pull_request.merged_at = '2026-12-10T09:00:00Z';
                    await save(merge);
                    providerState = 'merged';
                },
            );

            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
                closedAt: '2026-12-10T09:00:00Z',
            });
        });

        it('keeps the close date stored while an event without one waited', async () => {
            await save(payload('opened', { state: 'open' }));

            const label = payload('unassigned', { state: 'closed' });
            label.pull_request.closed_at = null;
            providerState = 'closed';
            await saveWhileHeld(label, async () => {
                await save(payload('closed', { state: 'closed' }));
            });

            expect(await stored()).toMatchObject({
                status: 'closed',
                closedAt: '2026-12-09T13:00:05Z',
            });
        });

        it('keeps a reopen stored while an event on the closed PR waited', async () => {
            await save(payload('opened', { state: 'open' }));
            await save(payload('closed', { state: 'closed' }));

            await saveWhileHeld(
                payload('assigned', { state: 'closed' }),
                async () => {
                    providerState = 'open';
                    await save(payload('reopened', { state: 'open' }));
                },
            );

            expect((await stored())?.status).toBe('open');
        });

        it('takes the merge date when a PR closed before is merged later', async () => {
            await save(payload('opened', { state: 'open' }));
            const earlyClose = payload('closed', { state: 'closed' });
            earlyClose.pull_request.closed_at = '2026-11-02T10:00:00Z';
            await save(earlyClose);

            // The reopen is read after the merge: the provider says closed.
            providerState = 'merged';
            await save(payload('reopened', { state: 'open' }));
            await save(payload('closed', { state: 'closed', merged: true }));

            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:05Z',
            });
        });

        it('takes the later date when a PR closed before closes again without a merge', async () => {
            await save(payload('opened', { state: 'open' }));
            const earlyClose = payload('closed', { state: 'closed' });
            earlyClose.pull_request.closed_at = '2026-11-02T10:00:00Z';
            await save(earlyClose);

            // Reopened before this deploys, or within seconds with the reopen
            // read after the second close: the stored row never left closed.
            await save(payload('closed', { state: 'closed' }));

            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: false,
                closedAt: '2026-12-09T13:00:05Z',
            });
        });

        it('keeps a close saved while a reopen that found the PR open waited', async () => {
            await save(payload('opened', { state: 'open' }));

            // The provider cannot be read (rate limit).
            providerState = undefined;
            await saveWhileHeld(
                payload('reopened', { state: 'open' }),
                async () => {
                    await save(payload('closed', { state: 'closed' }));
                },
            );

            // The reopen is the later event and the provider cannot say
            // otherwise: it is written, and the cron closes a wrong open.
            expect((await stored())?.status).toBe('open');
        });

        it('applies a merge that lost the first insert to an opened saved with it', async () => {
            await saveWhileHeld(
                payload('closed', { state: 'closed', merged: true }),
                async () => {
                    await save(payload('opened', { state: 'open' }));
                },
            );

            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
                closedAt: '2026-12-09T13:00:05Z',
            });
        });

        it('applies a merge that lost the first insert to a close and a reopen saved with it', async () => {
            const merge = payload('closed', { state: 'closed', merged: true });
            merge.pull_request.closed_at = '2026-12-10T09:00:00Z';
            merge.pull_request.merged_at = '2026-12-10T09:00:00Z';

            await saveWhileHeld(merge, async () => {
                await save(payload('closed', { state: 'closed' }));
                providerState = 'open';
                await save(payload('reopened', { state: 'open' }));
                providerState = 'merged';
            });

            expect(await stored()).toMatchObject({
                status: 'closed',
                merged: true,
                closedAt: '2026-12-10T09:00:00Z',
            });
        });

        it('moves updatedAt when an event that lost the insert changes nothing', async () => {
            // A reconciliation answer read before it must find the row changed.
            let readAt: Date | undefined;
            providerState = 'open';
            await saveWhileHeld(
                payload('closed', { state: 'closed' }),
                async () => {
                    await save(payload('opened', { state: 'open' }));
                    readAt = (await stored())?.updatedAt;
                    await new Promise((resolve) => setTimeout(resolve, 5));
                },
            );

            const after = await stored();
            expect(after?.status).toBe('open');
            expect(after?.updatedAt.getTime()).toBeGreaterThan(
                readAt!.getTime(),
            );
        });
    },
);
