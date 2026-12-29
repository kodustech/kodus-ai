import { BadRequestException } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';

import { ICliAuthSessionRepository } from '@libs/identity/domain/cli-auth/contracts/cli-auth-session.repository';
import {
    CompleteCliAuthSession,
    CreateCliAuthSession,
    ICliAuthSession,
} from '@libs/identity/domain/cli-auth/interfaces/cli-auth-session.interface';

import { CompleteCliLoginUseCase } from './complete-cli-login.use-case';
import { GetCliLoginInfoUseCase } from './get-cli-login-info.use-case';
import { InitiateCliDeviceLoginUseCase } from './initiate-cli-device-login.use-case';
import { InitiateCliLoginUseCase } from './initiate-cli-login.use-case';
import { PollCliLoginUseCase } from './poll-cli-login.use-case';

/**
 * The CLI login end to end against an in-memory session store: who can
 * redeem a session once someone authorizes it.
 */
class InMemorySessions implements ICliAuthSessionRepository {
    readonly rows = new Map<string, ICliAuthSession>();
    private seq = 0;

    async create(input: CreateCliAuthSession): Promise<ICliAuthSession> {
        const now = new Date();
        const row: ICliAuthSession = {
            uuid: `s-${++this.seq}`,
            status: 'pending',
            createdAt: now,
            updatedAt: now,
            ...input,
        };
        this.rows.set(row.uuid, row);
        return { ...row };
    }

    private find(pred: (row: ICliAuthSession) => boolean) {
        const row = [...this.rows.values()].find(pred);
        return row ? { ...row } : null;
    }

    async findByState(state: string) {
        return this.find((row) => row.state === state);
    }

    async findByDeviceCode(deviceCode: string) {
        return this.find((row) => row.deviceCode === deviceCode);
    }

    async findByUserCode(userCode: string) {
        return this.find(
            (row) => row.userCode === userCode && row.status === 'pending',
        );
    }

    async complete(uuid: string, data: CompleteCliAuthSession) {
        const row = this.rows.get(uuid)!;
        Object.assign(row, data, {
            status: 'completed',
            completedAt: new Date(),
        });
        return { ...row };
    }

    async markConsumed(uuid: string) {
        const row = this.rows.get(uuid);
        if (!row || row.status !== 'completed') return false;
        Object.assign(row, {
            status: 'consumed',
            consumedAt: new Date(),
            accessToken: null,
            refreshToken: null,
            authCodeHash: null,
        });
        return true;
    }

    async markDenied(uuid: string) {
        this.rows.get(uuid)!.status = 'denied';
    }

    async expirePending() {
        return 0;
    }
}

const approver = { uuid: 'user-approver', email: 'approver@acme.example' };

function pkce() {
    const verifier = randomBytes(32).toString('base64url');
    const challenge = createHash('sha256').update(verifier).digest('base64url');
    return { verifier, challenge };
}

function setup() {
    const sessions = new InMemorySessions();
    const config = { get: () => 'https://app.example' } as any;
    const authService = {
        login: jest.fn(async () => ({
            accessToken: 'approver-access-token',
            refreshToken: 'approver-refresh-token',
        })),
    } as any;
    return {
        sessions,
        initiate: new InitiateCliLoginUseCase(sessions, config),
        initiateDevice: new InitiateCliDeviceLoginUseCase(sessions, config),
        complete: new CompleteCliLoginUseCase(sessions, authService),
        poll: new PollCliLoginUseCase(sessions),
        info: new GetCliLoginInfoUseCase(sessions),
    };
}

describe('CLI browser (loopback) login', () => {
    it('releases the tokens once to the CLI holding the verifier and the callback code', async () => {
        const t = setup();
        const { verifier, challenge } = pkce();
        const init = await t.initiate.execute({
            port: 49152,
            codeChallenge: challenge,
        });

        expect(
            await t.poll.execute({ state: init.state, codeVerifier: verifier }),
        ).toEqual({ status: 'pending' });

        const done = await t.complete.execute({
            state: init.state,
            user: approver,
        });
        expect(done.code).toEqual(expect.any(String));

        const first = await t.poll.execute({
            state: init.state,
            code: done.code,
            codeVerifier: verifier,
        });
        expect(first).toEqual({
            status: 'completed',
            accessToken: 'approver-access-token',
            refreshToken: 'approver-refresh-token',
            userEmail: approver.email,
        });

        const again = await t.poll.execute({
            state: init.state,
            code: done.code,
            codeVerifier: verifier,
        });
        expect(again).toEqual({ status: 'consumed' });
        const row = [...t.sessions.rows.values()][0];
        expect(row.accessToken).toBeNull();
        expect(row.refreshToken).toBeNull();
    });

    it('does not release a session to the opener when another user authorizes it', async () => {
        // The opener holds a valid verifier for their own session. The
        // one-time code goes only to the approver's own loopback, so the
        // verifier alone does not redeem the session.
        const t = setup();
        const opener = pkce();
        const init = await t.initiate.execute({
            port: 49152,
            codeChallenge: opener.challenge,
        });
        await t.complete.execute({ state: init.state, user: approver });

        const redeemed = await t.poll.execute({
            state: init.state,
            codeVerifier: opener.verifier,
        });
        expect(redeemed).toEqual({ status: 'not_found' });

        const guessed = await t.poll.execute({
            state: init.state,
            code: randomBytes(32).toString('base64url'),
            codeVerifier: opener.verifier,
        });
        expect(guessed).toEqual({ status: 'not_found' });
        expect([...t.sessions.rows.values()][0].status).toBe('completed');
    });

    it('does not release a session to someone who only knows the state', async () => {
        const t = setup();
        const { challenge } = pkce();
        const init = await t.initiate.execute({
            port: 49152,
            codeChallenge: challenge,
        });
        const done = await t.complete.execute({
            state: init.state,
            user: approver,
        });

        expect(await t.poll.execute({ state: init.state })).toEqual({
            status: 'not_found',
        });
        expect(
            await t.poll.execute({
                state: init.state,
                code: done.code,
                codeVerifier: pkce().verifier,
            }),
        ).toEqual({ status: 'not_found' });
    });

    it('never releases a loopback session that has no challenge', async () => {
        const t = setup();
        const legacy = await t.sessions.create({
            state: 'a'.repeat(64),
            mode: 'loopback',
            redirectUri: 'http://127.0.0.1:49152/callback',
            expiresAt: new Date(Date.now() + 60_000),
        });
        await t.complete.execute({ state: legacy.state, user: approver });

        expect(
            await t.poll.execute({
                state: legacy.state,
                codeVerifier: pkce().verifier,
            }),
        ).toEqual({ status: 'not_found' });
    });

    it('refuses to open a browser session without an S256 challenge', async () => {
        const t = setup();
        await expect(
            t.initiate.execute({ port: 49152 }),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
            t.initiate.execute({
                port: 49152,
                codeChallenge: pkce().challenge,
                codeChallengeMethod: 'plain',
            }),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(t.sessions.rows.size).toBe(0);
    });

    it('gives the tokens to only one of two concurrent redeems', async () => {
        const t = setup();
        const { verifier, challenge } = pkce();
        const init = await t.initiate.execute({
            port: 49152,
            codeChallenge: challenge,
        });
        const done = await t.complete.execute({
            state: init.state,
            user: approver,
        });
        const redeem = () =>
            t.poll.execute({
                state: init.state,
                code: done.code,
                codeVerifier: verifier,
            });

        const results = await Promise.all([redeem(), redeem()]);
        expect(results.filter((r) => r.status === 'completed')).toHaveLength(1);
    });
});

describe('CLI device login', () => {
    it('is redeemed by the device code only, never by its state', async () => {
        const t = setup();
        const init = await t.initiateDevice.execute({});
        const row = [...t.sessions.rows.values()][0];
        await t.complete.execute({ userCode: init.userCode, user: approver });

        expect(await t.poll.execute({ state: row.state })).toEqual({
            status: 'not_found',
        });
        expect(
            (await t.poll.execute({ deviceCode: init.deviceCode })).status,
        ).toBe('completed');
    });

    it('does not reveal the session state to anyone holding the user code', async () => {
        const t = setup();
        const init = await t.initiateDevice.execute({});

        const info = await t.info.execute({ userCode: init.userCode });
        expect(info.found).toBe(true);
        expect(info).not.toHaveProperty('state');
    });

    it('does not put the user code in the link it hands out', async () => {
        const t = setup();
        const init = await t.initiateDevice.execute({});
        expect(init.verificationUriComplete).not.toContain(init.userCode);
    });
});
