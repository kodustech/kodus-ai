/**
 * INTEGRATION TEST — PullRequestsRepository.updateSuggestionsOfPullRequest
 * writes the implementation check of many suggestions of one PR in a single
 * update, and leaves them as the per-suggestion writes it replaces did.
 *
 * Requires a running MongoDB — see resolveMongoTestGate.
 */

import { Test, TestingModule } from '@nestjs/testing';
import { MongooseModule, getModelToken } from '@nestjs/mongoose';
import { ConfigModule } from '@nestjs/config';
import { Model } from 'mongoose';

import {
    PullRequestsModel,
    PullRequestsSchema,
} from '@libs/platformData/infrastructure/adapters/repositories/schemas/pullRequests.model';
import { PullRequestsRepository } from '@libs/platformData/infrastructure/adapters/repositories/pullRequests.repository';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import { SuggestionWrite } from '@libs/platformData/domain/pullRequests/interfaces/pullRequests.interface';
import { resolveMongoTestGate } from '../mongo-test-uri';

const { shouldSkip, mongoUri } = resolveMongoTestGate('kodus_test');

const K = 300;
const AT = '2026-01-01T00:00:00.000Z';
const LOCATIONS = 'implementationCheck.implementedLocations';

(shouldSkip ? describe.skip : describe)(
    'PullRequestsRepository — the check of one PR in a single update',
    () => {
        let repository: PullRequestsRepository;
        let model: Model<PullRequestsModel>;
        let module: TestingModule;
        const ORG = 'test-org-one-update-' + Date.now();
        const OTHER_ORG = ORG + '-other';

        // Every kind of write the check makes, over K suggestions: whole
        // records, grouped records field by field, raises, a raise the
        // stored status refuses, and locations added to a group.
        const kindOf = (i: number) => i % 5;
        const writesFor = (ids: string[]): SuggestionWrite[] =>
            ids.map((id, i) => {
                const record = {
                    checkedAt: AT,
                    version: 1,
                    outcome: 'decided',
                    verdict: ImplementationStatus.IMPLEMENTED,
                };
                const raise = {
                    status: ImplementationStatus.IMPLEMENTED,
                    notIn: [ImplementationStatus.IMPLEMENTED],
                    updatedAt: AT,
                };
                switch (kindOf(i)) {
                    case 0:
                        return { id, set: { implementationCheck: record } };
                    case 1:
                        return {
                            id,
                            set: { implementationCheck: record },
                            raise,
                        };
                    case 2:
                        return {
                            id,
                            set: {
                                'implementationCheck.checkedAt': AT,
                                'implementationCheck.outcome': 'decided',
                            },
                            unset: ['implementationCheck.reason'],
                            raise,
                        };
                    case 3:
                        return { id, addToSet: { [LOCATIONS]: ['b.rb:1-2'] } };
                    default:
                        return {
                            id,
                            set: {
                                implementationCheck: {
                                    ...record,
                                    outcome: 'unmeasured',
                                },
                            },
                        };
                }
            });

        const seed = async (number: number, organizationId = ORG) => {
            const suggestion = (i: number) => ({
                id: `s-${i}`,
                implementationStatus:
                    // Already implemented: the raise must not apply.
                    i === 6
                        ? ImplementationStatus.IMPLEMENTED
                        : ImplementationStatus.NOT_IMPLEMENTED,
                implementationCheck: {
                    reason: 'omitted',
                    implementedLocations: ['a.rb:1-2'],
                },
            });
            const files = Array.from({ length: 10 }, (_, f) => ({
                path: `app/${f}.rb`,
                suggestions: Array.from({ length: K / 10 }, (_, j) =>
                    suggestion(f * (K / 10) + j),
                ),
            }));
            // A file with no suggestions array must not fail the update.
            files.push({ path: 'app/empty.rb' } as any);
            const { insertedId } = await model.collection.insertOne({
                organizationId,
                number,
                status: 'open',
                repository: { id: 'repo-1', name: 'api' },
                files,
            });
            return insertedId.toString();
        };
        const suggestionsOf = async (number: number) =>
            (
                await model.collection.findOne({ organizationId: ORG, number })
            )?.files.flatMap((file: any) => file.suggestions ?? []);

        beforeAll(async () => {
            module = await Test.createTestingModule({
                imports: [
                    ConfigModule.forRoot(),
                    MongooseModule.forRoot(mongoUri),
                    MongooseModule.forFeature([
                        {
                            name: PullRequestsModel.name,
                            schema: PullRequestsSchema,
                        },
                    ]),
                ],
                providers: [PullRequestsRepository],
            }).compile();
            repository = module.get(PullRequestsRepository);
            model = module.get(getModelToken(PullRequestsModel.name));
        });

        afterAll(async () => {
            await model.deleteMany({
                organizationId: { $in: [ORG, OTHER_ORG] },
            });
            await module.close();
        });

        it(`leaves ${K} suggestions as one write each did, in one update`, async () => {
            const org = { organizationId: ORG, teamId: 'team-1' };
            const ids = Array.from({ length: K }, (_, i) => `s-${i}`);
            const writes = writesFor(ids);

            // Before: one update per suggestion, the raise guarded apart.
            const oneByOneId = await seed(1);
            for (const write of writes) {
                if (write.raise) {
                    await repository.updateSuggestion(
                        write.id,
                        {
                            implementationStatus: write.raise.status,
                            updatedAt: write.raise.updatedAt,
                        } as any,
                        org,
                        {
                            pullRequestId: oneByOneId,
                            implementationStatusNotIn: write.raise.notIn,
                            returnDocument: false,
                        },
                    );
                }
                await repository.updateSuggestion(
                    write.id,
                    (write.set ?? {}) as any,
                    org,
                    {
                        pullRequestId: oneByOneId,
                        unset: write.unset,
                        addToSet: write.addToSet,
                        returnDocument: false,
                    },
                );
            }

            const batchId = await seed(2);
            // Same suggestion ids in a sibling PR of the org and in a PR of
            // another org: the write must reach neither.
            await seed(4);
            await seed(2, OTHER_ORG);
            const untouched = async () => [
                await model.collection.findOne({
                    organizationId: ORG,
                    number: 4,
                }),
                await model.collection.findOne({
                    organizationId: OTHER_ORG,
                    number: 2,
                }),
            ];
            const untouchedBefore = await untouched();
            const spy = jest.spyOn(model, 'findOneAndUpdate');
            const written = await repository.updateSuggestionsOfPullRequest(
                writes,
                org,
                {
                    pullRequestId: batchId,
                    projection: [
                        'files.suggestions.id',
                        'files.suggestions.implementationStatus',
                        'files.suggestions.updatedAt',
                    ],
                },
            );
            expect(spy).toHaveBeenCalledTimes(1);
            spy.mockRestore();

            expect(await untouched()).toEqual(untouchedBefore);
            expect(await suggestionsOf(2)).toEqual(await suggestionsOf(1));
            const after = await suggestionsOf(2);
            expect(after[6].implementationStatus).toBe(
                ImplementationStatus.IMPLEMENTED,
            );
            expect(after[6].updatedAt).toBeUndefined();
            expect(after[1].implementationStatus).toBe(
                ImplementationStatus.IMPLEMENTED,
            );
            expect(after[2].implementationCheck).toEqual({
                implementedLocations: ['a.rb:1-2'],
                checkedAt: AT,
                outcome: 'decided',
            });
            expect(
                after[3].implementationCheck[LOCATIONS.split('.')[1]],
            ).toEqual(['a.rb:1-2', 'b.rb:1-2']);
            // What the check reads to tell whether a raise applied.
            const returned = written?.files?.flatMap(
                (f) => f.suggestions ?? [],
            );
            expect(returned).toHaveLength(K);
            const raisedNow = (i: number) =>
                returned[i].implementationStatus ===
                    ImplementationStatus.IMPLEMENTED &&
                !!returned[i].updatedAt &&
                new Date(returned[i].updatedAt).getTime() ===
                    new Date(AT).getTime();
            expect(raisedNow(1)).toBe(true);
            expect(raisedNow(2)).toBe(true);
            expect(raisedNow(6)).toBe(false);
        });

        it('only reads when every write adds nothing', async () => {
            const org = { organizationId: ORG, teamId: 'team-1' };
            const id = await seed(3);
            const before = await model.collection.findOne({
                number: 3,
                organizationId: ORG,
            });
            const spy = jest.spyOn(model, 'findOneAndUpdate');

            const read = await repository.updateSuggestionsOfPullRequest(
                [{ id: 's-0', addToSet: { [LOCATIONS]: [] } }],
                org,
                { pullRequestId: id, projection: ['files.suggestions.id'] },
            );

            expect(spy).not.toHaveBeenCalled();
            spy.mockRestore();
            expect(read?.uuid).toBe(id);
            // Only the projected ids, in the stored order; the file with no
            // suggestions comes back empty.
            expect(read?.files).toEqual([
                ...Array.from({ length: 10 }, (_, f) => ({
                    suggestions: Array.from({ length: K / 10 }, (_, j) => ({
                        id: `s-${f * (K / 10) + j}`,
                    })),
                })),
                {},
            ]);
            expect(
                await model.collection.findOne({
                    number: 3,
                    organizationId: ORG,
                }),
            ).toEqual(before);
        });

        it('writes a grouped record only while the locations it was decided from are what is stored', async () => {
            const org = { organizationId: ORG, teamId: 'team-1' };
            const id = await seed(5);
            // s-2 has no record at all yet.
            await model.collection.updateOne(
                { organizationId: ORG, number: 5 },
                {
                    $unset: {
                        'files.$[f].suggestions.$[s].implementationCheck': '',
                    },
                },
                {
                    arrayFilters: [
                        { 'f.suggestions.id': 's-2' },
                        { 's.id': 's-2' },
                    ],
                },
            );
            // Another check stores a location of s-1 after this one read one.
            await repository.updateSuggestion('s-1', {}, org, {
                pullRequestId: id,
                addToSet: { [LOCATIONS]: ['c.rb:3-4'] },
            });
            const record = (i: number, locationsSize: number) => ({
                id: `s-${i}`,
                locationsSize,
                set: {
                    'implementationCheck.checkedAt': AT,
                    'implementationCheck.outcome': 'decided',
                    'implementationCheck.verdict':
                        ImplementationStatus.PARTIALLY_IMPLEMENTED,
                },
            });

            await repository.updateSuggestionsOfPullRequest(
                [record(0, 1), record(1, 1), record(2, 0)],
                org,
                { pullRequestId: id },
            );

            const after = await suggestionsOf(5);
            expect(after[0].implementationCheck).toEqual({
                reason: 'omitted',
                implementedLocations: ['a.rb:1-2'],
                checkedAt: AT,
                outcome: 'decided',
                verdict: ImplementationStatus.PARTIALLY_IMPLEMENTED,
            });
            // Decided from one location while two are stored: left to the
            // check that stored the second.
            expect(after[1].implementationCheck).toEqual({
                reason: 'omitted',
                implementedLocations: ['a.rb:1-2', 'c.rb:3-4'],
            });
            expect(after[2].implementationCheck).toEqual({
                checkedAt: AT,
                outcome: 'decided',
                verdict: ImplementationStatus.PARTIALLY_IMPLEMENTED,
            });
        });

        it('keeps a verdict stored meanwhile when it records an unmeasured outcome', async () => {
            const org = { organizationId: ORG, teamId: 'team-1' };
            const id = await seed(6);
            // Another check decides s-0 after this one read it.
            await repository.updateSuggestion(
                's-0',
                {
                    'implementationCheck.verdict':
                        ImplementationStatus.IMPLEMENTED,
                } as any,
                org,
                { pullRequestId: id },
            );

            await repository.updateSuggestionsOfPullRequest(
                [
                    {
                        id: 's-0',
                        set: {
                            'implementationCheck.checkedAt': AT,
                            'implementationCheck.version': 1,
                            'implementationCheck.outcome': 'unmeasured',
                            'implementationCheck.reason': 'llm_error',
                        },
                    },
                ],
                org,
                { pullRequestId: id },
            );

            expect((await suggestionsOf(6))[0].implementationCheck).toEqual({
                reason: 'llm_error',
                implementedLocations: ['a.rb:1-2'],
                verdict: ImplementationStatus.IMPLEMENTED,
                checkedAt: AT,
                version: 1,
                outcome: 'unmeasured',
            });
        });

        it('writes a grouped record one by one only while the locations it was decided from are what is stored', async () => {
            const org = { organizationId: ORG, teamId: 'team-1' };
            const id = await seed(7);
            // Another check stores a location of s-1 after this one read one.
            await repository.updateSuggestion('s-1', {}, org, {
                pullRequestId: id,
                addToSet: { [LOCATIONS]: ['c.rb:3-4'] },
            });
            const record = {
                'implementationCheck.checkedAt': AT,
                'implementationCheck.outcome': 'decided',
                'implementationCheck.verdict': ImplementationStatus.IMPLEMENTED,
            } as any;
            const options = {
                pullRequestId: id,
                returnDocument: false,
                implementedLocationsSize: 1,
            };

            const kept = await repository.updateSuggestion(
                's-0',
                record,
                org,
                options,
            );
            const stale = await repository.updateSuggestion(
                's-1',
                {
                    ...record,
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                    updatedAt: AT,
                },
                org,
                {
                    ...options,
                    implementationStatusNotIn: [
                        ImplementationStatus.IMPLEMENTED,
                    ],
                },
            );

            expect(kept?.uuid).toBe(id);
            expect(stale).toBeNull();
            const after = await suggestionsOf(7);
            expect(after[0].implementationCheck).toEqual({
                reason: 'omitted',
                implementedLocations: ['a.rb:1-2'],
                checkedAt: AT,
                outcome: 'decided',
                verdict: ImplementationStatus.IMPLEMENTED,
            });
            expect(after[1].implementationStatus).toBe(
                ImplementationStatus.NOT_IMPLEMENTED,
            );
            expect(after[1].implementationCheck).toEqual({
                reason: 'omitted',
                implementedLocations: ['a.rb:1-2', 'c.rb:3-4'],
            });
        });

        it('replaces a record stored as null only while it is still null', async () => {
            const org = { organizationId: ORG, teamId: 'team-1' };
            const id = await seed(8);
            await model.collection.updateOne(
                { organizationId: ORG, number: 8 },
                {
                    $set: {
                        'files.$[f].suggestions.$[s].implementationCheck': null,
                    },
                },
                {
                    arrayFilters: [
                        { 'f.suggestions.id': { $in: ['s-0', 's-1'] } },
                        { 's.id': { $in: ['s-0', 's-1'] } },
                    ],
                },
            );
            // Another check writes a verdict on s-1 after this one found null.
            await repository.updateSuggestion(
                's-1',
                {
                    implementationCheck: {
                        outcome: 'decided',
                        verdict: ImplementationStatus.IMPLEMENTED,
                    },
                } as any,
                org,
                { pullRequestId: id },
            );
            const unmeasured = {
                implementationCheck: {
                    checkedAt: AT,
                    version: 1,
                    outcome: 'unmeasured',
                    reason: 'llm_error',
                },
            } as any;
            const options = {
                pullRequestId: id,
                returnDocument: false,
                implementationCheckIsNull: true,
            };

            await repository.updateSuggestion('s-0', unmeasured, org, options);
            await repository.updateSuggestion('s-1', unmeasured, org, options);

            const after = await suggestionsOf(8);
            expect(after[0].implementationCheck).toEqual(
                unmeasured.implementationCheck,
            );
            expect(after[1].implementationCheck).toEqual({
                outcome: 'decided',
                verdict: ImplementationStatus.IMPLEMENTED,
            });
        });
    },
);
