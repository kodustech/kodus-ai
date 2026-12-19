import { BitbucketCloudService } from '../bitbucket/bitbucket-cloud.service';

// Only the transport is replaced, so the Basic auth checked is the one the
// `bitbucket` client really sends.
const mockFetch = jest.fn();
jest.mock('node-fetch', () => {
    const fn = (...args: unknown[]) => mockFetch(...args);
    return Object.assign(fn, { default: fn, __esModule: true });
});

const PAT = 'secret-pat-value';
const ORG = { organizationId: 'org-1', teamId: 't1' };

const ok = (body: unknown) => ({
    status: 200,
    statusText: 'OK',
    ok: true,
    headers: new Headers({ 'content-type': 'application/json' }),
    json: async () => body,
    text: async () => JSON.stringify(body),
});

const basicUserOf = (call: unknown[]): string => {
    const init = call[1] as { headers?: unknown };
    const headers = new Headers(init?.headers as HeadersInit);
    const auth = headers.get('authorization') ?? '';
    return Buffer.from(auth.replace(/^Basic /, ''), 'base64')
        .toString()
        .split(':')[0];
};

const service = () => {
    const svc: any = Object.create(BitbucketCloudService.prototype);
    svc.logger = { warn: jest.fn(), error: jest.fn(), log: jest.fn() };
    svc.checkRepositoryPermissions = jest
        .fn()
        .mockResolvedValue({ success: true });
    svc.handleIntegration = jest.fn().mockResolvedValue('conn-1');
    return svc;
};

describe('Bitbucket Cloud token sign-in user', () => {
    beforeEach(() => {
        mockFetch.mockReset();
        mockFetch.mockResolvedValue(ok({ uuid: '{u}', username: 'dev' }));
    });

    it.each([
        ['blank', ''],
        ['whitespace', '  '],
        ['absent', undefined],
    ])(
        'signs in with the username when the email is %s, and stores no email',
        async (_, email) => {
            const svc = service();

            await svc.authenticateWithToken({
                organizationAndTeamData: ORG,
                username: 'dev',
                token: PAT,
                email,
            });

            expect(basicUserOf(mockFetch.mock.calls[0])).toBe('dev');
            expect(svc.checkRepositoryPermissions).toHaveBeenCalledWith(
                expect.objectContaining({
                    auth: { username: 'dev', token: PAT },
                }),
            );
            expect(svc.handleIntegration.mock.calls[0][0]).toEqual(
                expect.objectContaining({ username: 'dev', email: undefined }),
            );
        },
    );

    it('signs in with the email when one is given', async () => {
        const svc = service();

        await svc.authenticateWithToken({
            organizationAndTeamData: ORG,
            username: 'dev',
            token: PAT,
            email: ' dev@example.test ',
        });

        expect(basicUserOf(mockFetch.mock.calls[0])).toBe('dev@example.test');
        expect(svc.checkRepositoryPermissions).toHaveBeenCalledWith(
            expect.objectContaining({
                auth: { username: 'dev@example.test', token: PAT },
            }),
        );
        expect(svc.handleIntegration.mock.calls[0][0]).toEqual(
            expect.objectContaining({
                username: 'dev',
                email: 'dev@example.test',
            }),
        );
    });
});
