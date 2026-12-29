import { createHmac } from 'crypto';

import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { BitbucketController } from './bitbucket.controller';
import { ForgejoController } from './forgejo.controller';
import { GithubController } from './github.controller';
import { GitlabController } from './gitlab.controller';

/**
 * The receiver cannot judge a signature (only the worker knows which
 * integration a delivery is for), so it must hand what the provider sent to
 * the job, together with the exact bytes that were signed.
 */
describe('webhook receivers forward the delivery signature', () => {
    const ROOT = 'root-webhook-token';
    const previousRoot = process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN;
    const rawBody = Buffer.from('{"action":"opened"}');
    const digest = createHmac('sha256', 'integration-secret')
        .update(rawBody)
        .digest('hex');

    beforeAll(() => {
        process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = ROOT;
    });
    afterAll(() => {
        process.env.CODE_MANAGEMENT_WEBHOOK_TOKEN = previousRoot;
    });

    const deliver = async (
        Controller: any,
        headers: Record<string, string>,
    ) => {
        const execute = jest.fn().mockResolvedValue(undefined);
        const controller = new Controller({ execute });
        const res = {
            status: jest.fn().mockReturnThis(),
            send: jest.fn().mockReturnThis(),
        };

        controller.handleWebhook(
            {
                headers,
                body: JSON.parse(rawBody.toString()),
                rawBody,
            } as any,
            res as any,
        );
        await new Promise((resolve) => setImmediate(resolve));

        return execute.mock.calls[0]?.[0];
    };

    it.each([
        [
            PlatformType.GITHUB,
            GithubController,
            {
                'x-github-event': 'pull_request',
                'x-hub-signature-256': `sha256=${digest}`,
            },
        ],
        [
            PlatformType.BITBUCKET,
            BitbucketController,
            {
                'x-event-key': 'pullrequest:created',
                'x-hub-signature': `sha256=${digest}`,
            },
        ],
        [
            PlatformType.FORGEJO,
            ForgejoController,
            {
                'x-forgejo-event': 'pull_request',
                'x-forgejo-signature': digest,
            },
        ],
    ])(
        '%s: forwards the signature and the signed bytes',
        async (_p, Controller, headers) => {
            const input = await deliver(Controller, headers);

            expect(input.signature).toEqual({
                kind: 'hmac',
                digest,
                rawBody: rawBody.toString('base64'),
            });
        },
    );

    it('gitlab: forwards the token', async () => {
        const input = await deliver(GitlabController, {
            'x-gitlab-event': 'Merge Request Hook',
            'x-gitlab-token': 'integration-token',
        });

        expect(input.signature).toEqual({
            kind: 'token',
            token: 'integration-token',
        });
    });

    it('github: a delivery signed by the GitHub App is recognised without its body', async () => {
        const input = await deliver(GithubController, {
            'x-github-event': 'pull_request',
            'x-hub-signature-256': `sha256=${createHmac('sha256', ROOT)
                .update(rawBody)
                .digest('hex')}`,
        });

        expect(input.signature).toEqual({ kind: 'github-app' });
    });

    it('an unsigned delivery is forwarded as unsigned', async () => {
        const input = await deliver(GithubController, {
            'x-github-event': 'pull_request',
        });

        expect(input.signature).toBeNull();
    });
});
