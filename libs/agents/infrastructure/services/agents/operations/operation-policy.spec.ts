import {
    changesSomething,
    findSecretField,
    isReachable,
    withoutSecrets,
} from './operation-policy';

describe('operation policy', () => {
    it.each([
        '/agent/chat',
        '/auth/login',
        '/user',
        '/runtime/secrets/{id}',
        '/teams/{teamId}/cli-keys',
        '/runtime/environments/{environmentId}/configuration',
        '/runtime/runs/{runId}/events',
    ])('keeps %s out of conversations', (path) => {
        expect(isReachable(path)).toBe(false);
    });

    it.each(['/user-log/code-review-settings', '/kody-rules', '/teams'])(
        'lets %s in: a blocked prefix is a whole segment',
        (path) => expect(isReachable(path)).toBe(true),
    );

    it('treats every method but GET as a change, save the listed reads', () => {
        expect(changesSomething('GET', '/teams')).toBe(false);
        expect(changesSomething('POST', '/teams')).toBe(true);
        expect(changesSomething('DELETE', '/teams')).toBe(true);
        expect(changesSomething('POST', '/runtime/pull-request-runs')).toBe(
            false,
        );
    });

    it('finds a secret at any depth and says where', () => {
        expect(
            findSecretField({ body: { list: [{ clientSecret: 'x' }] } }),
        ).toBe('body.list.clientSecret');
        expect(findSecretField({ body: { apiKey: '' } })).toBeUndefined();
        expect(findSecretField({ body: { maxTokens: 10 } })).toBeUndefined();
    });

    it('hides secret values and keeps the rest', () => {
        expect(
            withoutSecrets({
                name: 'a',
                items: [{ api_key: 'k', token: { v: 1 }, password: null }],
                hasToken: true,
            }),
        ).toEqual({
            name: 'a',
            items: [{ api_key: '[hidden]', token: '[hidden]', password: null }],
            hasToken: true,
        });
    });
});
