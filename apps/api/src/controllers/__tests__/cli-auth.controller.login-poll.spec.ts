import 'reflect-metadata';

import { CliAuthController } from '../cli-auth.controller';

/** POST login-poll carries the proof in the body, under the CLI's names. */
describe('CliAuthController POST login-poll', () => {
    const make = () => {
        const poll = { execute: jest.fn().mockResolvedValue({ status: 'ok' }) };
        const controller = new CliAuthController(
            {} as any,
            {} as any,
            {} as any,
            poll as any,
            {} as any,
            {} as any,
        );
        return { controller, poll };
    };

    it('hands state, device_code, code and code_verifier to the poll use case', async () => {
        const { controller, poll } = make();

        await expect(
            controller.pollWithProof({
                state: 's-1',
                device_code: 'd-1',
                code: 'c-1',
                code_verifier: 'v-1',
            }),
        ).resolves.toEqual({ status: 'ok' });

        expect(poll.execute).toHaveBeenCalledWith({
            state: 's-1',
            deviceCode: 'd-1',
            code: 'c-1',
            codeVerifier: 'v-1',
        });
    });

    it('hands login-init code_challenge and its method to the initiate use case', async () => {
        const initiate = { execute: jest.fn().mockResolvedValue({}) };
        const controller = new CliAuthController(
            initiate as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
            {} as any,
        );

        await controller.initiate(
            { port: 5000, code_challenge: 'ch', code_challenge_method: 'S256' },
            'ua',
        );

        expect(initiate.execute).toHaveBeenCalledWith({
            port: 5000,
            userAgent: 'ua',
            codeChallenge: 'ch',
            codeChallengeMethod: 'S256',
        });
    });

    it('answers a missing body with an empty proof', async () => {
        const { controller, poll } = make();

        await controller.pollWithProof(undefined as any);

        expect(poll.execute).toHaveBeenCalledWith({
            state: undefined,
            deviceCode: undefined,
            code: undefined,
            codeVerifier: undefined,
        });
    });
});
