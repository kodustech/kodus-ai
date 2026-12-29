import { Inject, Injectable } from '@nestjs/common';

import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import {
    CLI_AUTH_SESSION_REPOSITORY_TOKEN,
    ICliAuthSessionRepository,
} from '@libs/identity/domain/cli-auth/contracts/cli-auth-session.repository';
import {
    authCodeMatches,
    verifierMatches,
} from '@libs/identity/domain/cli-auth/cli-login-proof';

export type PollCliLoginStatus =
    'pending' | 'completed' | 'consumed' | 'denied' | 'expired' | 'not_found';

export interface PollCliLoginInput {
    /** Loopback flow polls by state, device flow polls by deviceCode. */
    state?: string;
    deviceCode?: string;
    /** Loopback only: the one-time code the CLI received on its callback. */
    code?: string;
    /** Loopback only: the PKCE verifier behind the session's challenge. */
    codeVerifier?: string;
}

export interface PollCliLoginResult {
    status: PollCliLoginStatus;
    accessToken?: string;
    refreshToken?: string;
    userEmail?: string;
}

@Injectable()
export class PollCliLoginUseCase implements IUseCase<
    PollCliLoginInput,
    PollCliLoginResult
> {
    constructor(
        @Inject(CLI_AUTH_SESSION_REPOSITORY_TOKEN)
        private readonly sessionRepository: ICliAuthSessionRepository,
    ) {}

    async execute(input: PollCliLoginInput): Promise<PollCliLoginResult> {
        if (!input.state && !input.deviceCode) {
            return { status: 'not_found' };
        }

        const session = input.state
            ? await this.sessionRepository.findByState(input.state)
            : await this.sessionRepository.findByDeviceCode(input.deviceCode!);

        // Each mode is polled by its own handle only: a device session by the
        // device code the CLI never shows, a loopback session by its state.
        if (
            !session ||
            session.mode !== (input.state ? 'loopback' : 'device')
        ) {
            return { status: 'not_found' };
        }

        // Loopback sessions are polled by `state`, which also sits in the
        // browser URL. Knowing it proves nothing, so the caller must hold the
        // verifier behind the session's challenge. A session without one is
        // never released. Failures look like an unknown session.
        if (
            session.mode === 'loopback' &&
            !verifierMatches(input.codeVerifier, session.codeChallenge)
        ) {
            return { status: 'not_found' };
        }

        if (
            session.status === 'pending' &&
            session.expiresAt.getTime() < Date.now()
        ) {
            return { status: 'expired' };
        }

        if (session.status !== 'completed') {
            return { status: session.status };
        }

        // The code is minted on authorize and reaches only the loopback
        // server of the machine that authorized, so a session is redeemed
        // only with the code that machine received.
        if (
            session.mode === 'loopback' &&
            !authCodeMatches(input.code, session.authCodeHash)
        ) {
            return { status: 'not_found' };
        }

        // One-shot: only the poll that flips completed → consumed gets the
        // tokens, and the row keeps no copy of them afterwards.
        const released = await this.sessionRepository.markConsumed(
            session.uuid,
        );
        if (!released) {
            return { status: 'consumed' };
        }

        return {
            status: 'completed',
            accessToken: session.accessToken ?? undefined,
            refreshToken: session.refreshToken ?? undefined,
            userEmail: session.userEmail ?? undefined,
        };
    }
}
