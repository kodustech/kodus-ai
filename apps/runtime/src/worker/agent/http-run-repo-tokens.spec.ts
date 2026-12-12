import { sealSecret } from '@libs/runtime/run';

import { devSealKey } from '../../testing/dev-seal-key';
import { SealedSecretOpener } from '../secrets/sealed-tokens';
import { HttpRunRepoTokensClient } from './http-run-repo-tokens';

const RUN = 'run-1';
const secrets = new SealedSecretOpener(devSealKey());
const sealed = (plain: string, binding = RUN) => sealSecret(plain, devSealKey(), binding);
const input = { runId: RUN, attempt: 2, runToken: sealed('krt1.run-token') };
const answering = (status: number, body: unknown, seen: Array<{ url: string; headers: Record<string, string>; body: string }> = []) =>
    new HttpRunRepoTokensClient('https://api/', {
        secrets,
        connectRetryDelaysMs: [],
        fetch: async (url, init) => (seen.push({ url, headers: init.headers, body: init.body }), { status, ok: status < 300, json: async () => body }) as any,
    });

describe('fresh download tokens for a Run whose source ticket expired', () => {
    it('sends only the Run token and its scope, and keeps the tokens sealed for this Run', async () => {
        const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
        const repoToken = sealed('kst_fresh_base');
        const prRepoToken = sealed('kst_fresh_pr');
        const workspace = [{ repositoryId: 'r-billing', sealedRepoToken: sealed('kst_billing'), sealedPrRepoToken: sealed('kst_billing_pr') }];
        const out = await answering(200, { data: { repoToken, prRepoToken, workspace } }, seen).refresh(input);

        expect(out).toEqual({ status: 'issued', repoToken, prRepoToken, workspace });
        expect(seen[0].url).toBe('https://api/internal/runtime/run-repo-tokens');
        expect(seen[0].headers.authorization).toBe('Bearer krt1.run-token');
        expect(JSON.parse(seen[0].body)).toEqual({ v: 1, scope: { runId: RUN, attempt: 2 } });
    });

    it('refuses tokens sealed for another Run, and says when the Run has finished or the product refused', async () => {
        const other = sealed('kst_fresh', 'run-2');
        expect(await answering(200, { repoToken: other, prRepoToken: other }).refresh(input)).toMatchObject({ status: 'unavailable', message: expect.stringContaining('do not open for this Run') });
        expect(await answering(409, {}).refresh(input)).toMatchObject({ status: 'unavailable', message: expect.stringContaining('finished') });
        expect(await answering(429, { code: 'too_many_token_requests' }).refresh(input)).toMatchObject({ status: 'unavailable', message: 'the run token refresh answered 429' });
        expect(await answering(200, { repoToken: 'plain' }).refresh(input)).toMatchObject({ status: 'unavailable', message: expect.stringContaining('not a set of download tokens') });
    });

    it('a Run token sealed for another Run is never sent', async () => {
        const seen: Array<{ url: string; headers: Record<string, string>; body: string }> = [];
        const out = await answering(200, {}, seen).refresh({ ...input, runToken: sealed('krt1.run-token', 'run-2') });
        expect(out).toMatchObject({ status: 'unavailable', message: expect.stringContaining('does not open') });
        expect(seen).toHaveLength(0);
    });
});
