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

        const seed = async (number: number) => {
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
                organizationId: ORG,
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
            await model.deleteMany({ organizationId: ORG });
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
            expect(read).not.toBeNull();
            expect(
                await model.collection.findOne({
                    number: 3,
                    organizationId: ORG,
                }),
            ).toEqual(before);
        });
    },
);
