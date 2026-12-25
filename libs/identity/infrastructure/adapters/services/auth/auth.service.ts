import {
    Inject,
    Injectable,
    InternalServerErrorException,
    UnauthorizedException,
} from '@nestjs/common';
import { REFRESH_TOKEN_USE } from '@libs/identity/domain/auth/session-claims';
import { ConfigService } from '@nestjs/config';
import { JwtService } from '@nestjs/jwt';
import axios from 'axios';
import * as bcrypt from 'bcryptjs';
import { v4 as uuidv4 } from 'uuid';

import { INTEGRATION_REQUEST_TIMEOUT_MS } from '@libs/core/infrastructure/http/integration-timeouts';
import { createLogger } from '@libs/core/log/logger';
import { environment } from '@libs/ee/configs/environment';
import {
    statusCanSignIn,
    statusCanUseApp,
} from '@libs/identity/domain/user/user-status-access';
import { isEmailDeliveryConfigured } from '@libs/notifications/infrastructure/adapters/email-providers/email-delivery';
import {
    IAuthService,
    OAuthProviderIdentity,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';
import {
    AUTH_REPOSITORY_TOKEN,
    IAuthRepository,
} from '@libs/identity/domain/auth/contracts/auth.repository.contracts';
import {
    IUserRepository,
    USER_REPOSITORY_TOKEN,
} from '@libs/identity/domain/user/contracts/user.repository.contract';
import {
    ITeamMemberService,
    TEAM_MEMBERS_SERVICE_TOKEN,
} from '@libs/organization/domain/teamMembers/contracts/teamMembers.service.contracts';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import { UserEntity } from '@libs/identity/domain/user/entities/user.entity';
import { AuthProvider } from '@libs/core/domain/enums';
import { TeamMemberEntity } from '@libs/organization/domain/teamMembers/entities/teamMember.entity';
import {
    JWT,
    TokenResponse,
} from '@libs/core/infrastructure/config/types/jwt/jwt';
import { mapSimpleEntityToModel } from '@libs/core/infrastructure/repositories/mappers';
import { UserModel } from '../../repositories/schemas/user.model';
import { getExpiryDate } from '@libs/common/utils/transforms/date';
import { IAuth } from '@libs/identity/domain/auth/interfaces/auth.interface';
import {
    assertEmailLinkPurpose,
    EMAIL_LINK_PURPOSE,
    passwordStamp,
    sameStamp,
} from './email-link-token';

/** A provider's confirmation time: a string that parses as a date. */
function isProviderTimestamp(value: unknown): boolean {
    return typeof value === 'string' && !Number.isNaN(Date.parse(value));
}

/**
 * The requests a browser sends together with one expired session (the proxy
 * renews on each of them) reach the API within moments of each other. A token
 * presented again this soon after it was exchanged is one of them, and it
 * renews too.
 */
const REFRESH_TWIN_WINDOW_MS = 10_000;

/** Whether a spent token was exchanged by a renewal moments ago. */
function isTwinOfRenewal(row: { rotatedAt?: Date | null }): boolean {
    if (!row.rotatedAt) return false;
    const rotatedAt = new Date(row.rotatedAt).getTime();
    const since = Date.now() - rotatedAt;
    return since >= 0 && since < REFRESH_TWIN_WINDOW_MS;
}

/** Long enough for one conversation turn and the calls it makes. */
const MEMBER_SESSION_TTL = '15m';

@Injectable()
export class AuthService implements IAuthService {
    protected jwtConfig: JWT;

    private readonly logger = createLogger(AuthService.name);

    constructor(
        private readonly configService: ConfigService,
        private readonly jwtService: JwtService,
        @Inject(AUTH_REPOSITORY_TOKEN)
        private readonly authRepository: IAuthRepository,
        @Inject(USER_REPOSITORY_TOKEN)
        private readonly userRepository: IUserRepository,
        @Inject(TEAM_MEMBERS_SERVICE_TOKEN)
        private readonly teamMemberService: ITeamMemberService,
    ) {
        this.jwtConfig = this.configService.get<JWT>('jwtConfig');
    }

    async validateUser(
        userEntity: Partial<IUser>,
    ): Promise<Partial<IUser>> | undefined {
        const userLogged = await this.userRepository.getLoginData(
            userEntity.email,
        );

        return userLogged;
    }

    async login(
        userEntity: Partial<UserEntity>,
        authProvider: AuthProvider,
    ): Promise<any> {
        this.assertCanSignIn(userEntity);

        const teamMember = await this.teamMemberService.findOne({
            user: { uuid: userEntity?.uuid },
            organization: { uuid: userEntity?.organization?.uuid },
        });

        const tokens = await this.createToken(userEntity, teamMember);

        await this.createAuth(userEntity, tokens, authProvider);

        return tokens;
    }

    async createMemberSession(
        userId: string,
        organizationId: string,
    ): Promise<string | null> {
        const user = await this.userRepository.findOne({ uuid: userId });
        if (
            !user ||
            !statusCanUseApp(user.status) ||
            user.organization?.uuid !== organizationId
        ) {
            return null;
        }
        const teamMember = await this.teamMemberService.findOne({
            user: { uuid: userId },
            organization: { uuid: organizationId },
        });
        return this.jwtService.signAsync(
            await this.sessionClaims(user, teamMember),
            { secret: this.jwtConfig.secret, expiresIn: MEMBER_SESSION_TTL },
        );
    }

    async logout(refreshToken: string): Promise<{ success: true }> {
        try {
            const refreshTokenAuth = await this.authRepository.findRefreshToken(
                {
                    refreshToken: refreshToken,
                },
            );

            if (refreshTokenAuth) {
                await this.authRepository.endRefreshToken(
                    refreshTokenAuth.uuid,
                );
            }
        } catch (error) {
            // Never log the refresh token itself (it's a bearer secret) —
            // only the failure, via the structured logger with redaction.
            this.logger.error({
                message: 'Failed to invalidate refresh token on logout',
                context: AuthService.name,
                error,
            });
        }

        // The stored row is the session's secret: it is not the answer.
        return { success: true };
    }

    async refreshToken(oldRefreshToken: string) {
        try {
            const payload = this.verifyToken(oldRefreshToken);

            const refreshTokenAuth =
                await this.getStoredRefreshToken(oldRefreshToken);

            this.validateRefreshToken(refreshTokenAuth);
            // Exchanged moments ago by a request sent with this one: no turn
            // is left for it, and it renews as the first did.
            const twin = refreshTokenAuth.used === true;

            const userEntity = await this.userRepository.findOne({
                uuid: payload.sub,
            });
            this.assertCanSignIn(userEntity);
            // A session opened before the password changed does not renew.
            if (
                payload.pwd !== undefined &&
                !sameStamp(
                    payload.pwd,
                    passwordStamp(this.jwtConfig.secret, userEntity.password),
                )
            ) {
                throw new UnauthorizedException(
                    'Refresh token is invalid or has expired',
                );
            }

            const teamMember = await this.teamMemberService.findOne({
                user: { uuid: userEntity?.uuid },
                organization: { uuid: userEntity?.organization?.uuid },
            });

            const tokens = await this.createToken(userEntity, teamMember);

            // Only one request turns the token. One that loses that race to a
            // request sent with it renews too; one that lost it to a sign-out
            // does not.
            if (
                !twin &&
                !(await this.authRepository.spendRefreshToken(
                    refreshTokenAuth.uuid,
                ))
            ) {
                this.validateRefreshToken(
                    await this.getStoredRefreshToken(oldRefreshToken),
                );
            }

            await this.createAuth(
                userEntity,
                tokens,
                refreshTokenAuth.authProvider,
            );

            return tokens;
        } catch (error) {
            throw new UnauthorizedException(
                'Refresh token is invalid or has expired',
                error,
            );
        }
    }

    // Pending accounts still sign in: the web sends them to confirm the email
    // or to wait for approval. Deactivated or removed accounts do not.
    private assertCanSignIn(user?: Partial<IUser>): void {
        if (!user || !statusCanSignIn(user.status)) {
            throw new UnauthorizedException('api.users.unauthorized');
        }
    }

    async revokeSessions(userId: string): Promise<void> {
        await this.authRepository.revokeAllForUser(userId);
    }

    async createForgotPassToken(uuid: string, email: string) {
        try {
            const user = await this.validateUser({
                email,
            });
            if (!user || !user.uuid) {
                throw new UnauthorizedException('api.users.unauthorized');
            }
            if (user.uuid !== uuid) {
                throw new UnauthorizedException(
                    'User ID does not match the provided email.',
                );
            }
            const token = await this.jwtService.signAsync(
                {
                    uuid,
                    email,
                    purpose: EMAIL_LINK_PURPOSE.RESET_PASSWORD,
                    pws: passwordStamp(this.jwtConfig.secret, user.password),
                },
                {
                    secret: this.jwtConfig.secret,
                    expiresIn: '24h',
                },
            );
            return token;
        } catch (e) {
            this.logger.error({
                message: 'Failed to create email token',
                context: AuthService.name,
                metadata: {
                    uuid,
                    email,
                },
                error: e,
            });
            throw new InternalServerErrorException('Failed to create token');
        }
    }
    async verifyForgotPassToken(token: string) {
        const invalidLink = () =>
            new UnauthorizedException(
                'Reset password token is invalid or has expired',
            );

        let payload: ReturnType<typeof assertEmailLinkPurpose>;
        try {
            payload = assertEmailLinkPurpose(
                this.jwtService.verify(token, {
                    secret: this.jwtConfig.secret,
                }),
                EMAIL_LINK_PURPOSE.RESET_PASSWORD,
            );
        } catch (error) {
            throw new UnauthorizedException(
                'Reset password token is invalid or has expired',
                error,
            );
        }

        // Links mailed before the stamp existed have no purpose claim and
        // keep working until they expire (24h).
        if (payload.purpose !== EMAIL_LINK_PURPOSE.RESET_PASSWORD) {
            return payload;
        }

        // A failed lookup is not an invalid link: let it surface as is.
        const user = await this.validateUser({
            email: payload.email as string,
        });
        if (
            !user ||
            user.uuid !== payload.uuid ||
            !sameStamp(
                payload.pws,
                passwordStamp(this.jwtConfig.secret, user.password),
            )
        ) {
            throw invalidLink();
        }

        // The hash the link was checked against. The reset writes only
        // while the account still has it, so one link changes the
        // password once even when two requests race.
        return { ...payload, matchedPasswordHash: user.password };
    }

    async createEmailToken(uuid: string, email: string): Promise<string> {
        try {
            const user = await this.validateUser({
                email,
            });
            if (!user || !user.uuid) {
                throw new UnauthorizedException('api.users.unauthorized');
            }
            if (user.uuid !== uuid) {
                throw new UnauthorizedException(
                    'User ID does not match the provided email.',
                );
            }
            const token = await this.jwtService.signAsync(
                { uuid, email, purpose: EMAIL_LINK_PURPOSE.CONFIRM_EMAIL },
                {
                    secret: this.jwtConfig.secret,
                    expiresIn: '24h',
                },
            );
            return token;
        } catch (e) {
            this.logger.error({
                message: 'Failed to generate email confirmation token',
                context: AuthService.name,
                metadata: {
                    uuid,
                    email,
                },
                error: e,
            });
            throw new InternalServerErrorException('Failed to create token');
        }
    }

    async verifyEmailToken(token: string): Promise<any> {
        try {
            return assertEmailLinkPurpose(
                this.jwtService.verify(token, {
                    secret: this.jwtConfig.secret,
                }),
                EMAIL_LINK_PURPOSE.CONFIRM_EMAIL,
            );
        } catch (e) {
            this.logger.error({
                message: 'Email token verification failed',
                context: AuthService.name,
                error: e,
            });
            throw new UnauthorizedException(
                'Email token is invalid or has expired',
            );
        }
    }

    /** What a session says of its member (see sessionMatchesUser). */
    private async sessionClaims(
        user: Partial<UserEntity>,
        teamMember?: Partial<TeamMemberEntity>,
    ) {
        const passwordHash =
            user.password ??
            (await this.userRepository.findOne({ uuid: user.uuid }))?.password;

        return {
            email: user.email,
            emailVerified: Boolean(user.emailVerifiedAt),
            emailVerificationRequired:
                environment.API_CLOUD_MODE || isEmailDeliveryConfigured(),
            role: user.role,
            teamRole: teamMember?.teamRole,
            status: user.status,
            pwd: passwordStamp(this.jwtConfig.secret, passwordHash),
            sub: user.uuid,
            organizationId: user.organization.uuid,
            iss: 'kodus-orchestrator',
            aud: 'web',
        };
    }

    private async createToken(
        user: Partial<UserEntity>,
        teamMember?: Partial<TeamMemberEntity>,
    ): Promise<TokenResponse> {
        try {
            const payload = await this.sessionClaims(user, teamMember);

            const access_token = await this.jwtService.signAsync(payload, {
                secret: this.jwtConfig.secret,
                expiresIn: this.jwtConfig.expiresIn,
            });

            // A random jti makes every refresh token unique: the same claims
            // signed twice in one second would otherwise give the same JWT,
            // and a rotation would store the token it just marked as used.
            const refresh_token = await this.jwtService.signAsync(
                { ...payload, use: REFRESH_TOKEN_USE, jti: uuidv4() },
                {
                    secret: this.jwtConfig.refreshSecret,
                    expiresIn: this.jwtConfig.refreshExpiresIn,
                },
            );

            return {
                accessToken: access_token,
                refreshToken: refresh_token,
            };
        } catch (error) {
            throw new UnauthorizedException('Login is invalid', error);
        }
    }

    private async createAuth(
        userEntity: Partial<IUser>,
        tokens: TokenResponse,
        authProvider: AuthProvider,
    ): Promise<void> {
        try {
            const uuid = uuidv4();

            const userModel = mapSimpleEntityToModel(userEntity, UserModel);

            const expiryDate = getExpiryDate(this.jwtConfig.refreshExpiresIn);

            const tokenEntity: IAuth = {
                uuid: uuid,
                user: userModel,
                refreshToken: tokens.refreshToken,
                used: false,
                expiryDate: expiryDate,
                // Nothing of the session or of the sign-in provider is kept
                // here: the row's own columns say all that is read.
                authDetails: null,
                authProvider,
            };

            await this.authRepository.saveRefreshToken({
                ...tokenEntity,
            });
        } catch (error) {
            // The exact token is already stored (refresh tokens issued before
            // they carried a jti could repeat within one second). Nothing is
            // lost. The error is not logged: its
            // bind parameters and detail carry the token itself.
            if (isRefreshTokenAlreadyStored(error)) {
                this.logger.warn({
                    message:
                        'Refresh token already stored by a concurrent refresh of the same token',
                    context: AuthService.name,
                    metadata: {
                        userUuid: userEntity?.uuid,
                        organizationId: userEntity?.organization?.uuid,
                        authProvider,
                    },
                });
                return;
            }

            // Do NOT rethrow: the caller already holds valid tokens and login
            // should still succeed. But this MUST be visible — a failed
            // persist means the refresh token was never stored, so the user's
            // NEXT refresh will fail (forcing a re-login). Surface it loudly
            // instead of swallowing to stdout. Log identity, never the token.
            this.logger.error({
                message:
                    'Failed to persist refresh token after login — token issued but not stored; subsequent refresh will fail',
                context: AuthService.name,
                metadata: {
                    userUuid: userEntity?.uuid,
                    organizationId: userEntity?.organization?.uuid,
                    authProvider,
                },
                error,
            });
        }
    }

    private verifyToken(token: string) {
        try {
            return this.jwtService.verify(token, {
                secret: this.jwtConfig.refreshSecret,
            });
        } catch (e) {
            // Token value is a secret — log only the verification failure.
            this.logger.error({
                message: 'Refresh token verification failed',
                context: AuthService.name,
                error: e,
            });
            throw new UnauthorizedException(
                'Refresh token is invalid or has expired',
            );
        }
    }

    private async getStoredRefreshToken(token: string) {
        return await this.authRepository.findRefreshToken({
            refreshToken: token,
        });
    }

    /**
     * A refresh token renews once; the requests a browser sends together with
     * it renew within moments, and any later use is only refused. It ends no
     * other session: the web can renew in a server-side auth() call that does
     * not store the successor, so a spent token that comes back is no proof
     * that another client holds it.
     *
     * When it expires is the token's own signed `exp`, checked on verify: the
     * stored date is derived from the same setting by a looser parser and is
     * not a second authority.
     */
    private validateRefreshToken(refreshTokenAuth: any) {
        if (
            !refreshTokenAuth ||
            (refreshTokenAuth.used && !isTwinOfRenewal(refreshTokenAuth))
        ) {
            throw new UnauthorizedException(
                'Refresh token is invalid or has expired',
            );
        }
    }

    async hashPassword(password: string, salt: number): Promise<string> {
        return await bcrypt.hash(password, salt);
    }

    async match(enteredPassword: string, dbPassword: string): Promise<boolean> {
        return await bcrypt.compare(enteredPassword, dbPassword);
    }

    /**
     * Resolve the identity an OAuth provider vouches for, by calling the
     * provider's own API with the access token the browser obtained during
     * the OAuth handshake. This is the authentication step the OAuth login
     * path was missing: without it, `/auth/oauth` trusted a client-supplied
     * email and issued a JWT for any account. The caller
     * must use the returned email — not any email from the request body — as
     * the account identity. Any failure is surfaced as Unauthorized without
     * leaking provider detail.
     */
    async verifyOAuthProviderEmail(
        authProvider: AuthProvider,
        accessToken: string,
    ): Promise<OAuthProviderIdentity> {
        if (!accessToken || typeof accessToken !== 'string') {
            throw new UnauthorizedException('Missing OAuth provider token');
        }

        try {
            switch (authProvider) {
                case AuthProvider.GITHUB:
                    return await this.verifyGithubToken(accessToken);
                case AuthProvider.GITLAB:
                    return await this.verifyGitlabToken(accessToken);
                default:
                    throw new UnauthorizedException(
                        'Unsupported OAuth provider',
                    );
            }
        } catch (error) {
            if (error instanceof UnauthorizedException) {
                throw error;
            }
            // Network error, non-2xx, malformed body — never trust the token.
            throw new UnauthorizedException(
                'Could not verify OAuth provider token',
            );
        }
    }

    /**
     * Confirms the sign-in came through the OAuth app configured for the web
     * (apps/web/src/core/config/auth.ts). GitHub answers 2xx only for a token
     * of the app in the URL.
     */
    private async assertGithubLoginApp(
        baseUrl: string,
        headers: Record<string, string>,
        accessToken: string,
    ): Promise<void> {
        const clientId = this.loginAppSetting('WEB_OAUTH_GITHUB_CLIENT_ID');
        const clientSecret = this.loginAppSetting(
            'WEB_OAUTH_GITHUB_CLIENT_SECRET',
        );
        if (!clientId || !clientSecret) {
            return;
        }

        await this.assertLoginApp(AuthProvider.GITHUB, clientId, async () => {
            const check = await axios.post(
                `${baseUrl}/applications/${encodeURIComponent(clientId)}/token`,
                { access_token: accessToken },
                {
                    headers,
                    auth: { username: clientId, password: clientSecret },
                    timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
                },
            );
            return check.data?.app?.client_id;
        });
    }

    /** Same check for GitLab, on the instance the login itself uses. */
    private async assertGitlabLoginApp(
        origin: string,
        accessToken: string,
    ): Promise<void> {
        const clientId = this.loginAppSetting('WEB_OAUTH_GITLAB_CLIENT_ID');
        if (!clientId) {
            return;
        }

        await this.assertLoginApp(AuthProvider.GITLAB, clientId, async () => {
            const info = await axios.get(`${origin}/oauth/token/info`, {
                headers: { Authorization: `Bearer ${accessToken}` },
                timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
            });
            return info.data?.application?.uid;
        });
    }

    /**
     * Unset on self-hosted leaves sign-in as it was before the check existed.
     * Cloud always sets it, so there an unset value refuses the sign-in.
     */
    private loginAppSetting(name: string): string | undefined {
        const value = process.env[name]?.trim();
        if (value) {
            return value;
        }
        if (environment.API_CLOUD_MODE) {
            this.logger.error({
                message: `Provider login refused: ${name} is not set on the API. Set it to the web's value.`,
                context: AuthService.name,
                metadata: { variable: name },
            });
            throw new UnauthorizedException(
                'Could not verify OAuth provider token',
            );
        }
        this.logger.warn({
            message: `Provider login app check is off: ${name} is not set on the API. Set it to the web's value to turn the check on.`,
            context: AuthService.name,
            metadata: { variable: name },
        });
        return undefined;
    }

    private async assertLoginApp(
        provider: AuthProvider,
        clientId: string,
        readAppId: () => Promise<unknown>,
    ): Promise<void> {
        let appId: unknown;
        let status: number | undefined;
        try {
            appId = await readAppId();
        } catch (error) {
            // Keep the status only: the raw axios error carries the token and
            // the client secret in its config.
            status = (error as { response?: { status?: number } })?.response
                ?.status;
        }
        if (appId === clientId) {
            return;
        }
        this.logger.warn({
            message: `Provider login not confirmed for the configured ${provider} OAuth app`,
            context: AuthService.name,
            metadata: { provider, status },
        });
        throw new UnauthorizedException(
            'Could not verify OAuth provider token',
        );
    }

    private async verifyGithubToken(
        accessToken: string,
    ): Promise<OAuthProviderIdentity> {
        const baseUrl = 'https://api.github.com';
        const apiHeaders = {
            'Accept': 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'kodus-auth',
        };
        await this.assertGithubLoginApp(baseUrl, apiHeaders, accessToken);

        const headers = {
            ...apiHeaders,
            Authorization: `Bearer ${accessToken}`,
        };

        const profile = await axios.get(`${baseUrl}/user`, {
            headers,
            timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
        });

        // GitHub's /user `email` is the PUBLIC, user-settable, UNVERIFIED
        // profile email. Trusting it lets a token that cannot read verified
        // emails (no `user:email` scope, or a failed /user/emails call) set the
        // public email to a victim's address and impersonate that account.
        // Only an address confirmed by /user/emails is
        // acceptable — never seed the identity from the profile email alone.
        const profileEmail: string | undefined =
            profile.data?.email ?? undefined;
        let email: string | undefined;
        try {
            const emails = await axios.get(`${baseUrl}/user/emails`, {
                headers,
                timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
            });
            const list: Array<{
                email: string;
                primary: boolean;
                verified: boolean;
            }> = Array.isArray(emails.data) ? emails.data : [];
            const verified = list.filter((e) => e.verified);
            // Keep the account's existing identity. The web historically keyed
            // the account on GitHub's public profile email (NextAuth
            // `user.email`), so when that address is itself verified, return it
            // as-is — this is still correct because the profile email
            // is only trusted once it appears in the verified list. Otherwise
            // fall back to the primary verified address, then any verified one.
            const profileVerified =
                !!profileEmail &&
                verified.some(
                    (e) => e.email.toLowerCase() === profileEmail.toLowerCase(),
                );
            email = profileVerified
                ? profileEmail
                : (verified.find((e) => e.primary) ?? verified[0])?.email;
        } catch (error) {
            // A degradation, not a fatal error — but we must not fall back to
            // the unverified profile email, so the login is rejected below.
            // Log the sanitized reason only; never the token or the raw axios
            // error, whose config.headers would leak the bearer token.
            this.logger.warn({
                message:
                    'GitHub /user/emails lookup failed; rejecting OAuth login (no verified email)',
                context: AuthService.name,
                metadata: {
                    error:
                        error instanceof Error ? error.message : String(error),
                },
            });
        }

        if (!email) {
            throw new UnauthorizedException(
                'GitHub token has no verified email',
            );
        }

        // Return the address exactly as the provider stores it — do not
        // lower-case it. `getLoginData` resolves the account case-insensitively
        // but prefers an exact-case match, so preserving the casing keeps the
        // user on their own row.
        return {
            email,
            name: profile.data?.name || profile.data?.login,
            // Only an address in GitHub's verified list gets here.
            emailVerified: true,
        };
    }

    private async verifyGitlabToken(
        accessToken: string,
    ): Promise<OAuthProviderIdentity> {
        // A self-hosted install points the web at its own GitLab through
        // WEB_GITLAB_OAUTH_URL (apps/web/src/core/config/auth.ts); honor the
        // same variable here so the token is validated against that instance.
        // API_GITLAB_TOKEN_URL is the legacy/back-compat fallback and ships
        // empty, which would otherwise send every self-hosted login to
        // gitlab.com and 401.
        const origin = new URL(
            process.env.WEB_GITLAB_OAUTH_URL ||
                process.env.API_GITLAB_TOKEN_URL ||
                'https://gitlab.com',
        ).origin;
        await this.assertGitlabLoginApp(origin, accessToken);

        const profile = await axios.get(`${origin}/api/v4/user`, {
            headers: { Authorization: `Bearer ${accessToken}` },
            timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
        });

        const email: string | undefined = profile.data?.email ?? undefined;
        if (!email) {
            throw new UnauthorizedException(
                'GitLab token has no verified email',
            );
        }

        return {
            email,
            name: profile.data?.name || profile.data?.username,
            // A self-managed GitLab may run with email confirmation off; the
            // address counts as proven only when GitLab says it confirmed it.
            emailVerified: isProviderTimestamp(profile.data?.confirmed_at),
        };
    }

    private async refreshThirdPartyToken(
        refreshToken: string,
        authProvider: AuthProvider,
    ): Promise<
        TokenResponse & {
            refreshTokenExpiresAt: number;
        }
    > {
        let url: string;
        let clientId: string;
        let clientSecret: string;

        switch (authProvider) {
            case AuthProvider.GITHUB:
                url = 'https://github.com/login/oauth/access_token';
                clientId = process.env.GLOBAL_GITHUB_CLIENT_ID;
                clientSecret = process.env.API_GITHUB_CLIENT_SECRET;
                break;
            case AuthProvider.GITLAB:
                // Same instance the login flow validated against
                // (WEB_GITLAB_OAUTH_URL); its token endpoint is <origin>/oauth/token.
                url = process.env.WEB_GITLAB_OAUTH_URL
                    ? `${new URL(process.env.WEB_GITLAB_OAUTH_URL).origin}/oauth/token`
                    : process.env.API_GITLAB_TOKEN_URL ||
                      'https://gitlab.com/oauth/token';
                clientId = process.env.GLOBAL_GITLAB_CLIENT_ID;
                clientSecret = process.env.GLOBAL_GITLAB_CLIENT_SECRET;
                break;
            default:
                throw new UnauthorizedException('Invalid auth provider');
        }

        type RefreshResponse = {
            refresh_token: string;
            access_token: string;
            expires_at: number;
        };

        const response = await axios.post(
            url,
            {
                client_id: clientId,
                client_secret: clientSecret,
                refresh_token: refreshToken,
                grant_type: 'refresh_token',
            },
            {
                headers: {
                    'Content-Type': 'application/json',
                },
                timeout: INTEGRATION_REQUEST_TIMEOUT_MS,
            },
        );

        if (!response || response.status !== 200) {
            throw new UnauthorizedException(
                `Error refreshing third party token from ${authProvider}`,
            );
        }

        const data = JSON.parse(response.data) as RefreshResponse;

        if (!data.refresh_token || !data.access_token || !data.expires_at) {
            throw new UnauthorizedException(
                `Invalid response from ${authProvider} token refresh`,
            );
        }

        return {
            refreshToken: data.refresh_token,
            accessToken: data.access_token,
            refreshTokenExpiresAt: data.expires_at,
        };
    }
}

/** Unique constraint on auth."refreshToken" (baseline migration). */
const REFRESH_TOKEN_UNIQUE_CONSTRAINT = 'UQ_5fb5d6abb950a839551fe3c5de9';

function isRefreshTokenAlreadyStored(error: unknown): boolean {
    const candidate = error as {
        code?: string;
        constraint?: string;
        driverError?: { code?: string; constraint?: string };
    };
    const source = candidate?.driverError ?? candidate;
    return (
        source?.code === '23505' &&
        source?.constraint === REFRESH_TOKEN_UNIQUE_CONSTRAINT
    );
}
