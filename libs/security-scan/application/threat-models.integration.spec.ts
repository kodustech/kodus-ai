import { randomUUID } from 'crypto';
import mongoose from 'mongoose';
import { resolveMongoTestGate } from '../../../test/integration/mongo-test-uri';
import { ThreatModels } from './threat-models';

const gate = resolveMongoTestGate('kodus_test', false);
const describeIfMongo = gate.shouldSkip ? describe.skip : describe;
const repo = { platform: 'github', host: 'github.com', id: '42' };
const area = (path: string) => ({
    path,
    exposure: 'public' as const,
    assets: ['payment' as const],
    reason: 'charges cards',
});

describeIfMongo('what Kodus understood, on a real Mongo', () => {
    let connection: mongoose.Connection;
    beforeAll(async () => {
        connection = await mongoose
            .createConnection(gate.mongoUri, {
                dbName: `test_areas_${randomUUID()}`,
            })
            .asPromise();
    });
    afterAll(async () => {
        await connection?.dropDatabase();
        await connection?.close();
    });

    it("keeps the team's corrections through the next scans, and goes back when asked", async () => {
        const models = new ThreatModels(connection);
        const paths = async () =>
            (await models.list('org', repo)).map((a) => [
                a.path,
                !!a.kodus,
                a.team?.removed ?? a.team?.exposure,
            ]);
        await models.recordDeduced(
            'org',
            repo,
            ['a/', 'b/', 'c/'].map(area),
            true,
        );
        await models.mark(
            'org',
            repo,
            { path: 'a/', exposure: 'internal' },
            'x',
        );
        await models.mark('org', repo, { path: 'b/', removed: true }, 'x');

        // Another read of everything: c/ is gone, the team's stay.
        await models.recordDeduced('org', repo, [area('a/'), area('d/')], true);
        expect((await paths()).sort()).toEqual([
            ['a/', true, 'internal'],
            ['b/', false, true],
            ['d/', true, undefined],
        ]);
        // A read of what changed only adds.
        await models.recordDeduced('org', repo, [area('e/')], false);
        expect(await paths()).toHaveLength(4);

        await models.mark('org', repo, { path: 'a/', clear: true }, 'x');
        await models.mark('org', repo, { path: 'b/', clear: true }, 'x');
        expect((await paths()).sort()).toEqual([
            ['a/', true, undefined],
            ['d/', true, undefined],
            ['e/', true, undefined],
        ]);
        expect(await models.list('other-org', repo)).toEqual([]);
    });
});
