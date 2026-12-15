/**
 * The PR page and the Cockpit read the run that stands for a PR's result:
 * a re-check that was skipped, or a CLI check, never replaces the verdict
 * Kody's comment on the PR shows (QA of #2763).
 *
 * Runs against a REAL MongoDB in a throwaway database.
 */
import mongoose, { Connection, Model } from 'mongoose';

import {
    BusinessValidationRunModel,
    BusinessValidationRunSchema,
} from './validation-run.model';
import { ValidationRunRepository } from './validation-run.repository';
import { resolveMongoTestGate } from '../../../../test/integration/mongo-test-uri';

// Runs in CI (TEST_MONGODB_URI); skips locally without it.
const gate = resolveMongoTestGate('kodus_test', false);
const TEST_DB = 'kodus_bl_standing_it';
const ORG = 'org-bl-standing-it';
const REPO = 'repo-1';

const at = (minute: number) =>
    new Date(`2026-12-04T20:${String(minute).padStart(2, '0')}:00Z`);

const base = (pullRequestNumber: number) => ({
    organizationId: ORG,
    teamId: 'team-1',
    repositoryId: REPO,
    repositoryName: 'claude-athena',
    pullRequestNumber,
    references: [],
    attempts: [],
    trackers: ['Linear'],
    unseenFiles: [],
});
const task = (state: 'met' | 'partial' | 'missing') => ({
    tracker: 'Linear',
    id: 'KOD-1',
    readAt: at(0).toISOString(),
    passed: state === 'met',
    requirements: [{ requirement: 'Refund partial orders', state }],
    outOfScope: [],
});
const verdict = (
    pullRequestNumber: number,
    minute: number,
    state: 'met' | 'partial' | 'missing',
    door = 'command',
) => ({
    ...base(pullRequestNumber),
    door,
    outcome: 'validated',
    passed: state === 'met',
    tasks: [task(state)],
    createdAt: at(minute),
});
const skipped = (
    pullRequestNumber: number,
    minute: number,
    skipReason: string,
) => ({
    ...base(pullRequestNumber),
    door: 'command',
    outcome: 'skipped',
    skipReason,
    tasks: [],
    createdAt: at(minute),
});

const person = (login: string) => ({ login, kind: 'person' });

let connection: Connection | null = null;

(gate.shouldSkip ? describe.skip : describe)(
    'Business Logic standing result (real MongoDB)',
    () => {
        let model: Model<BusinessValidationRunModel>;
        let repository: ValidationRunRepository;

        beforeAll(async () => {
            connection = await mongoose
                .createConnection(gate.mongoUri, {
                    dbName: TEST_DB,
                    serverSelectionTimeoutMS: 2000,
                })
                .asPromise();
            await connection.dropDatabase();
            model = connection.model<BusinessValidationRunModel>(
                BusinessValidationRunModel.name,
                BusinessValidationRunSchema,
            );
            await model.init();
            // timestamps would overwrite createdAt: insert raw.
            await model.collection.insertMany([
                // #51: passed, then a re-check skipped as too large.
                verdict(51, 20, 'met'),
                skipped(51, 21, 'too_large_for_model'),
                // #52: gaps, then passed on the PR, then a CLI run with gaps,
                // each naming a different author.
                { ...verdict(52, 10, 'missing'), author: person('ana') },
                { ...verdict(52, 20, 'met', 'auto'), author: person('bia') },
                {
                    ...verdict(52, 30, 'missing', 'cli'),
                    author: person('caio'),
                },
                // #53: only skips.
                skipped(53, 10, 'no_reference'),
                skipped(53, 20, 'tracker_unavailable'),
                // #54: only the CLI checked it, then a skip.
                verdict(54, 10, 'partial', 'cli'),
                skipped(54, 20, 'tracker_unavailable'),
                // #56: passed before the range, a skipped re-check inside it.
                {
                    ...verdict(56, 0, 'met'),
                    createdAt: new Date('2026-11-20T10:00:00Z'),
                },
                skipped(56, 15, 'tracker_unavailable'),
                // #57: gaps from the review, then a passing preview posted
                // from the settings page (CLI door, with a previewId).
                verdict(57, 10, 'missing', 'auto'),
                { ...verdict(57, 20, 'met', 'cli'), previewId: 'preview-1' },
                // #58: passed on the PR, a skipped re-check, then a CLI run.
                verdict(58, 15, 'met', 'auto'),
                skipped(58, 25, 'tracker_unavailable'),
                verdict(58, 35, 'missing', 'cli'),
                // #55: plain, newest is a verdict.
                skipped(55, 10, 'tracker_unavailable'),
                verdict(55, 20, 'met', 'auto'),
            ] as never[]);
            repository = new ValidationRunRepository(model as never);
        });

        afterAll(async () => {
            await connection?.dropDatabase();
            await connection?.close();
        });

        const view = (pullRequestNumber: number) =>
            repository.forPullRequestView({
                organizationId: ORG,
                repositoryId: REPO,
                pullRequestNumber,
            });

        it('keeps the verdict after a skipped re-check and returns the skip beside it', async () => {
            const runs = await view(51);

            expect(runs.latest).toMatchObject({
                outcome: 'validated',
                passed: true,
            });
            expect(runs.latest?.createdAt).toEqual(at(20));
            expect(runs.skippedSince).toMatchObject({
                outcome: 'skipped',
                skipReason: 'too_large_for_model',
            });
            expect(runs.checks).toBe(2);
        });

        it("reads the PR's own verdict over a newer CLI run, with progress from the PR's history", async () => {
            const runs = await view(52);

            expect(runs.latest).toMatchObject({ door: 'auto', passed: true });
            expect(runs.skippedSince).toBeUndefined();
            expect(runs.previousValidated?.createdAt).toEqual(at(10));
            expect(runs.checks).toBe(3);
        });

        it('shows the newest skip when the PR was never judged', async () => {
            const runs = await view(53);

            expect(runs.latest).toMatchObject({
                skipReason: 'tracker_unavailable',
            });
            expect(runs.skippedSince).toBeUndefined();
        });

        it('falls back to a CLI verdict when nothing was judged on the PR', async () => {
            const runs = await view(54);

            expect(runs.latest).toMatchObject({
                door: 'cli',
                outcome: 'validated',
            });
            expect(runs.skippedSince).toMatchObject({
                skipReason: 'tracker_unavailable',
            });
        });

        it('still returns the skipped re-check when a CLI run came after it', async () => {
            const runs = await view(58);

            expect(runs.latest?.door).toBe('auto');
            expect(runs.latest?.passed).toBe(true);
            expect(runs.latest?.createdAt).toEqual(at(15));
            expect(runs.skippedSince?.skipReason).toBe('tracker_unavailable');
            expect(runs.skippedSince?.createdAt).toEqual(at(25));
            expect(runs.checks).toBe(3);
        });

        it('reads a preview posted from the settings page as the verdict on the PR', async () => {
            const runs = await view(57);

            expect(runs.latest).toMatchObject({
                door: 'cli',
                previewId: 'preview-1',
                passed: true,
            });
            expect(runs.previousValidated?.createdAt).toEqual(at(10));

            const grouped = await repository.latestPerPullRequest(
                ORG,
                { from: at(0), to: at(59) },
                {},
                { verdictsOnly: true, standing: true },
            );
            expect(
                grouped.find((r) => r.pullRequestNumber === 57),
            ).toMatchObject({ previewId: 'preview-1', passed: true });
        });

        it("saves a judge timeout's model and limit, and the PR page reads them (#2747)", async () => {
            await repository.create({
                ...base(60),
                door: 'auto',
                outcome: 'skipped',
                skipReason: 'judge_timeout',
                timeout: { model: 'deepseek-v4.1-flash', seconds: 300 },
                tasks: [],
            } as never);

            const runs = await view(60);

            expect(runs.latest?.skipReason).toBe('judge_timeout');
            expect(runs.latest?.timeout).toEqual({
                model: 'deepseek-v4.1-flash',
                seconds: 300,
            });
        });

        it('saves the documents a task was checked without, and the PR page reads them (#2724)', async () => {
            const unread = ['artifact #4 qa.md (over the 3-document limit)'];
            await repository.create({
                ...base(61),
                door: 'command',
                outcome: 'validated',
                passed: true,
                tasks: [{ ...task('met'), unreadDocuments: unread }],
            } as never);

            const runs = await view(61);

            expect(runs.latest?.passed).toBe(true);
            expect(runs.latest?.tasks[0].unreadDocuments).toEqual(unread);
        });

        it('the PR page reads the tasks left unchecked beside a checked one (#2724, #2747)', async () => {
            const notJudged = [
                {
                    tracker: 'Linear',
                    id: 'KOD-2',
                    timeout: { model: 'gpt-5.5', seconds: 300 },
                },
            ];
            const thinTasks = [
                {
                    tracker: 'GitHub',
                    id: '#81',
                    unreadDocuments: ['qa.md (over the 3-document limit)'],
                },
            ];
            await repository.create({
                ...base(62),
                door: 'command',
                outcome: 'validated',
                passed: true,
                tasks: [task('met')],
                notJudged,
                thinTasks,
            } as never);

            const runs = await view(62);

            expect(runs.latest?.notJudged).toEqual(notJudged);
            expect(runs.latest?.thinTasks).toEqual(thinTasks);
        });

        it('returns nothing for a PR with no runs', async () => {
            expect(await view(99)).toEqual({ checks: 0 });
        });

        it('groups the Cockpit by the same standing run, keeping the earliest author', async () => {
            const runs = await repository.latestPerPullRequest(
                ORG,
                { from: at(0), to: at(59) },
                {},
                { verdictsOnly: true, standing: true },
            );
            const byPr = Object.fromEntries(
                runs.map((r) => [r.pullRequestNumber, r]),
            );

            expect(Object.keys(byPr).sort()).toEqual([
                '51',
                '52',
                '53',
                '54',
                '55',
                '57',
                '58',
            ]);
            expect(byPr[51]).toMatchObject({
                outcome: 'validated',
                passed: true,
            });
            expect(byPr[52]).toMatchObject({ door: 'auto', passed: true });
            // The author of the PR's earliest run, not of the run it stands on.
            expect(byPr[52].firstAuthor).toEqual({
                login: 'ana',
                kind: 'person',
            });
            expect(byPr[58]).toMatchObject({ door: 'auto', passed: true });
            expect(byPr[53]).toMatchObject({
                skipReason: 'tracker_unavailable',
            });
            expect(byPr[54]).toMatchObject({ door: 'cli' });
            expect(byPr[55]).toMatchObject({ door: 'auto', passed: true });
            // Newest first by the run each PR stands on, with no helper field left.
            const times = runs.map((r) => r.createdAt.getTime());
            expect(times).toEqual([...times].sort((a, b) => b - a));
            expect(runs[runs.length - 1].pullRequestNumber).toBe(54);
            for (const r of runs) {
                expect(r).not.toHaveProperty('run');
                expect(r).not.toHaveProperty('rank');
            }
        });

        it('leaves out a PR whose verdict came before the range and only had a skip in it', async () => {
            const runs = await repository.latestPerPullRequest(
                ORG,
                { from: at(0), to: at(59) },
                {},
                { verdictsOnly: true, standing: true },
            );

            expect(runs.map((r) => r.pullRequestNumber)).not.toContain(56);
        });

        it('still reads the newest run for the settings health card', async () => {
            const runs = await repository.latestPerPullRequest(ORG, {
                from: at(0),
                to: at(59),
            });
            const byPr = Object.fromEntries(
                runs.map((r) => [r.pullRequestNumber, r]),
            );

            expect(byPr[51]).toMatchObject({ outcome: 'skipped' });
            expect(byPr[52]).toMatchObject({ door: 'cli' });
        });
    },
);
