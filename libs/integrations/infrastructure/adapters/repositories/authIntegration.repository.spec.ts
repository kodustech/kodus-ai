import { FindOperator } from 'typeorm';

import {
    AuthIntegrationRepository,
    KEEP_WEBHOOK_SIGNING_SQL,
} from './authIntegration.repository';

/**
 * find() matches authDetails by JSON containment, as findOne() does, and
 * loads each row's organization, so a caller can see every organization an
 * installation is linked to (the GitHub App "linked to another
 * organization" check reads them all).
 */
describe('AuthIntegrationRepository.find', () => {
    const setup = () => {
        const find = jest.fn().mockResolvedValue([]);
        const repository = new AuthIntegrationRepository({ find } as any);
        return { repository, find };
    };

    it('filters authDetails by containment and loads the organization and workspace', async () => {
        const { repository, find } = setup();

        await repository.find({
            authDetails: { installationId: 4242 },
            status: true,
        } as any);

        const options = find.mock.calls[0][0];
        expect(options.relations).toEqual({ organization: true, team: true });
        expect(options.where.status).toBe(true);
        const condition = options.where.authDetails as FindOperator<unknown>;
        expect(condition).toBeInstanceOf(FindOperator);
        expect(condition.type).toBe('raw');
        expect(condition.objectLiteralParameters).toEqual({
            authDetails: JSON.stringify({ installationId: 4242 }),
        });
        // JSON containment: the stored details hold the asked ones.
        expect(condition.getSql?.('ai.auth_details')).toBe(
            'ai.auth_details @> :authDetails',
        );
    });

    it('adds no authDetails condition when none is asked for', async () => {
        const { repository, find } = setup();

        await repository.find({ status: true } as any);
        await repository.find({ status: true, authDetails: {} } as any);

        expect(find.mock.calls[0][0].where).not.toHaveProperty('authDetails');
        expect(find.mock.calls[1][0].where).not.toHaveProperty('authDetails');
    });

    // The GitHub App link check reads every row's organization: one entity
    // per row, each with its organization, or the check never fires.
    it('returns one entity per row, each with its organization', async () => {
        const rows = [
            { uuid: 'ai-1', status: true, organization: { uuid: 'org-1' } },
            { uuid: 'ai-2', status: true, organization: { uuid: 'org-2' } },
        ];
        const repository = new AuthIntegrationRepository({
            find: jest.fn().mockResolvedValue(rows),
        } as any);

        const found = await repository.find({ status: true } as any);

        expect(found).toHaveLength(2);
        expect(found.map((e) => e.uuid)).toEqual(['ai-1', 'ai-2']);
        expect(found.map((e) => e.organization?.uuid)).toEqual([
            'org-1',
            'org-2',
        ]);
    });

    it('returns an empty list when no row matches', async () => {
        const repository = new AuthIntegrationRepository({
            find: jest.fn().mockResolvedValue([]),
        } as any);

        await expect(repository.find({ status: true } as any)).resolves.toEqual(
            [],
        );
    });

    it('lets a database error through instead of answering "no links"', async () => {
        const find = jest
            .fn()
            .mockRejectedValue(new Error('connection terminated'));
        const repository = new AuthIntegrationRepository({ find } as any);

        await expect(repository.find({ status: true } as any)).rejects.toThrow(
            'connection terminated',
        );
    });
});

/**
 * Marks an integration as signing in one statement that merges the version
 * into the stored details: rewriting them would drop a token refreshed in
 * between (the SQL was run on Postgres: tokens and every other key stay, a
 * null authDetails becomes {"webhookVersion": 2}).
 */
describe('AuthIntegrationRepository.markWebhooksSigned', () => {
    it('merges webhookVersion 2 into the details of the integration', async () => {
        const qb: Record<string, jest.Mock> = {};
        for (const step of ['update', 'set', 'where']) {
            qb[step] = jest.fn(() => qb);
        }
        qb.execute = jest.fn().mockResolvedValue({ affected: 1 });
        const createQueryBuilder = jest.fn(() => qb);
        const repository = new AuthIntegrationRepository({
            createQueryBuilder,
        } as any);

        await repository.markWebhooksSigned('int-1');

        const { authDetails } = qb.set.mock.calls[0][0];
        expect(Object.keys(qb.set.mock.calls[0][0])).toEqual(['authDetails']);
        expect(authDetails()).toBe(
            `COALESCE("authDetails", '{}'::jsonb) || jsonb_build_object('webhookVersion', 2)`,
        );
        expect(qb.where).toHaveBeenCalledWith(
            'uuid = (SELECT auth_integration_id FROM integrations WHERE uuid = :integrationId)',
            { integrationId: 'int-1' },
        );
        expect(qb.execute).toHaveBeenCalledTimes(1);
    });
});

/**
 * The fleet-wide claim on reinstalling an integration's webhook secrets. The
 * SQL was run on Postgres: of six sessions racing on one row only one got it,
 * a second claim within the window gets nothing, one after it gets the row,
 * and the tokens stay.
 */
describe('AuthIntegrationRepository.claimWebhookUpgrade', () => {
    const setup = (affected: number | undefined) => {
        const qb: Record<string, jest.Mock> = {};
        for (const step of ['update', 'set', 'where', 'andWhere']) {
            qb[step] = jest.fn(() => qb);
        }
        qb.execute = jest.fn().mockResolvedValue({ affected });
        const repository = new AuthIntegrationRepository({
            createQueryBuilder: jest.fn(() => qb),
        } as any);
        return { repository, qb };
    };

    it('stamps the integration only when no claim is within the window', async () => {
        const { repository, qb } = setup(1);

        await expect(
            repository.claimWebhookUpgrade('int-1', 24 * 60 * 60 * 1000),
        ).resolves.toBe(true);

        expect(Object.keys(qb.set.mock.calls[0][0])).toEqual(['authDetails']);
        expect(qb.set.mock.calls[0][0].authDetails()).toBe(
            `COALESCE("authDetails", '{}'::jsonb) || jsonb_build_object('webhookUpgradeAt', to_jsonb(now()))`,
        );
        expect(qb.where).toHaveBeenCalledWith(
            'uuid = (SELECT auth_integration_id FROM integrations WHERE uuid = :integrationId)',
            { integrationId: 'int-1' },
        );
        expect(qb.andWhere).toHaveBeenCalledWith(
            `("authDetails"->>'webhookUpgradeAt' IS NULL OR ("authDetails"->>'webhookUpgradeAt')::timestamptz < now() - make_interval(secs => :retryAfterSeconds))`,
            { retryAfterSeconds: 86400 },
        );
    });

    it.each([
        ['another worker holds it', 0],
        ['the driver reports nothing', undefined],
    ])('answers false when %s', async (_label, affected) => {
        const { repository } = setup(affected);

        await expect(
            repository.claimWebhookUpgrade('int-1', 1000),
        ).resolves.toBe(false);
    });
});

/**
 * A reconnect or a token refresh writes new details over the stored ones.
 * The webhook signing state is not part of the token, so it has to survive
 * that write, or the integration silently stops refusing unsigned
 * deliveries.
 */
describe('AuthIntegrationRepository.update', () => {
    const build = () => {
        const qb: Record<string, jest.Mock> = {};
        for (const step of ['update', 'where', 'set', 'setParameter']) {
            qb[step] = jest.fn(() => qb);
        }
        qb.execute = jest.fn().mockResolvedValue({ affected: 0 });
        const repository = new AuthIntegrationRepository({
            createQueryBuilder: jest.fn(() => qb),
        } as any);
        return { qb, repository };
    };

    it('keeps the stored webhook signing state when new details replace the old', async () => {
        const { qb, repository } = build();
        const authDetails = { authMode: 'token', authToken: 'enc-new' };

        await repository.update(
            { uuid: 'auth-1' },
            { authDetails, status: true },
        );

        const set = qb.set.mock.calls[0][0];
        expect(set.status).toBe(true);
        expect(set.authDetails()).toBe(KEEP_WEBHOOK_SIGNING_SQL);
        expect(qb.setParameter).toHaveBeenCalledWith(
            'newAuthDetails',
            JSON.stringify(authDetails),
        );
        expect(KEEP_WEBHOOK_SIGNING_SQL).toContain("'webhookVersion'");
        expect(KEEP_WEBHOOK_SIGNING_SQL).toContain("'webhookUpgradeAt'");
        expect(KEEP_WEBHOOK_SIGNING_SQL).toMatch(
            /\|\| CAST\(:newAuthDetails AS jsonb\)$/,
        );
    });

    it('writes other updates as they are', async () => {
        const { qb, repository } = build();

        await repository.update({ uuid: 'auth-1' }, { status: false });

        expect(qb.set).toHaveBeenCalledWith({ status: false });
        expect(qb.setParameter).not.toHaveBeenCalled();
    });
});
