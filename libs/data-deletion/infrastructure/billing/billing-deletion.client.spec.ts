import {
    HttpBillingDeletion,
    SelfHostedBillingDeletion,
} from './billing-deletion.client';

function make() {
    const http = { get: jest.fn(), post: jest.fn() };
    return { http, client: new HttpBillingDeletion(http as any) };
}

describe('HttpBillingDeletion', () => {
    it('freezes with the deletion id as the idempotency key', async () => {
        const { http, client } = make();
        http.post.mockResolvedValue({ frozen: true });

        await client.freeze('org-1', 'del-1');

        expect(http.post).toHaveBeenCalledWith(
            'organizations/org-1/freeze',
            { deletionId: 'del-1' },
            { headers: { 'Idempotency-Key': 'deletion-freeze:del-1' } },
        );
    });

    it('fails the freeze when billing does not confirm it', async () => {
        const { http, client } = make();
        http.post.mockResolvedValue({ frozen: false });

        await expect(client.freeze('org-1', 'del-1')).rejects.toThrow(
            /not confirmed/,
        );
    });

    it('closes, keyed by the deletion, and returns what billing verified', async () => {
        const { http, client } = make();
        const verified = {
            done: true,
            subscriptions: [
                { id: 'sub_1', scope: 'connection', status: 'canceled' },
            ],
            pendingTopUps: 0,
            refundedTopUps: 1,
        };
        http.post.mockResolvedValue(verified);

        await expect(client.close('org-1', 'del-1')).resolves.toEqual(verified);
        expect(http.post).toHaveBeenCalledWith(
            'organizations/org-1/close',
            { deletionId: 'del-1' },
            { headers: { 'Idempotency-Key': 'deletion-close:del-1' } },
        );
    });

    it('purges, keyed by the deletion', async () => {
        const { http, client } = make();
        http.post.mockResolvedValue({ purged: true });

        await client.purge('org-1', 'del-1');

        expect(http.post).toHaveBeenCalledWith(
            'organizations/org-1/purge',
            { deletionId: 'del-1' },
            { headers: { 'Idempotency-Key': 'deletion-purge:del-1' } },
        );
    });

    it('reads the preview', async () => {
        const { http, client } = make();
        http.get.mockResolvedValue({
            trialEndsAt: null,
            subscriptions: [],
            creditBalanceUsd: 12.5,
        });

        await expect(client.preview('org-1')).resolves.toEqual({
            applicable: true,
            trialEndsAt: null,
            subscriptions: [],
            creditBalanceUsd: 12.5,
        });
        expect(http.get).toHaveBeenCalledWith(
            'organizations/org-1/deletion-preview',
        );
    });
});

describe('SelfHostedBillingDeletion', () => {
    it('has nothing to freeze, close or purge, and says billing does not apply', async () => {
        const billing = new SelfHostedBillingDeletion();
        await expect(billing.freeze()).resolves.toBeUndefined();
        await expect(billing.close()).resolves.toEqual({
            done: true,
            subscriptions: [],
            pendingTopUps: 0,
            refundedTopUps: 0,
        });
        await expect(billing.purge()).resolves.toBeUndefined();
        await expect(billing.preview()).resolves.toEqual({
            applicable: false,
            subscriptions: [],
            creditBalanceUsd: 0,
        });
    });
});
