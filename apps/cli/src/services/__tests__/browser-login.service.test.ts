import { createHash } from 'node:crypto';
import { describe, it, expect, vi, beforeEach } from 'vitest';

const openMock = vi.hoisted(() => vi.fn());
vi.mock('open', () => ({ default: openMock }));

vi.mock('../api/cli-auth.api.js', () => ({
    cliAuthApi: {
        initLoopback: vi.fn(),
        redeem: vi.fn(),
        poll: vi.fn(),
    },
}));

import { cliAuthApi } from '../api/cli-auth.api.js';
import { loginViaBrowser } from '../browser-login.service.js';

const api = vi.mocked(cliAuthApi);
const tokens = {
    status: 'completed' as const,
    accessToken: 'access',
    refreshToken: 'refresh',
    userEmail: 'dev@acme.example',
};

/** Plays the browser: once the CLI opens the page, hit its loopback callback. */
function browserRedirectsTo(query: (port: number) => string) {
    api.initLoopback.mockImplementation(async (port: number) => {
        openMock.mockImplementationOnce(async () => {
            await fetch(`http://127.0.0.1:${port}/callback?${query(port)}`);
        });
        return {
            verificationUri: 'https://app.example/cli/authorize?state=s1',
            state: 's1',
            expiresIn: 600,
        };
    });
}

describe('loginViaBrowser', () => {
    beforeEach(() => {
        vi.clearAllMocks();
    });

    it('redeems with the callback code and the verifier behind the challenge it sent', async () => {
        browserRedirectsTo(() => 'state=s1&code=one-time-code');
        api.redeem.mockResolvedValue(tokens);

        const result = await loginViaBrowser();

        expect(result).toEqual({
            accessToken: 'access',
            refreshToken: 'refresh',
            userEmail: 'dev@acme.example',
        });
        const [, challenge] = api.initLoopback.mock.calls[0];
        const { state, code, codeVerifier } = api.redeem.mock.calls[0][0];
        expect({ state, code }).toEqual({ state: 's1', code: 'one-time-code' });
        expect(
            createHash('sha256').update(codeVerifier).digest('base64url'),
        ).toBe(challenge);
        expect(api.poll).not.toHaveBeenCalled();
    });

    it('falls back to the state poll when the server sends no code', async () => {
        browserRedirectsTo(() => 'state=s1');
        api.poll.mockResolvedValue(tokens);

        await loginViaBrowser();

        expect(api.poll).toHaveBeenCalledWith({ state: 's1' });
        expect(api.redeem).not.toHaveBeenCalled();
    });

    it('refuses a callback for another state', async () => {
        browserRedirectsTo(() => 'state=other&code=c');

        await expect(loginViaBrowser()).rejects.toThrow(/state mismatch/);
        expect(api.redeem).not.toHaveBeenCalled();
    });
});
