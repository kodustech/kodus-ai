import { AuthProvider } from '@libs/core/domain/enums';

import { IUser } from '../../user/interfaces/user.interface';

/** The account an OAuth provider token belongs to. */
export interface OAuthProviderIdentity {
    email: string;
    name?: string;
    /** The provider says the owner of the account proved the address. */
    emailVerified: boolean;
}

export const AUTH_SERVICE_TOKEN = Symbol.for('AuthService');

export interface IAuthService {
    validateUser(
        userEntity: Partial<IUser>,
    ): Promise<Partial<IUser>> | undefined;
    /**
     * Verify an OAuth provider access token against that provider's own API
     * and return the identity the provider vouches for. Throws
     * UnauthorizedException if the token is missing, invalid, or the provider
     * reports no verified email. The returned email — never a client-supplied
     * one — is the only trustworthy identity for an OAuth login.
     */
    verifyOAuthProviderEmail(
        authProvider: AuthProvider,
        accessToken: string,
    ): Promise<OAuthProviderIdentity>;
    login(
        userEntity: Partial<IUser>,
        authProvider: AuthProvider,
    ): Promise<any>;
    /**
     * A short session for Kodus itself to act as a member who is not at the
     * browser (chat). It cannot be renewed. Null when the account is not an
     * active one of that organization.
     */
    createMemberSession(
        userId: string,
        organizationId: string,
    ): Promise<string | null>;
    logout(refreshToken: string): Promise<{ success: true }>;
    refreshToken(oldRefreshToken: string): Promise<any>;
    hashPassword(password: string, saltOrRounds: number): Promise<string>;
    match(enteredPassword: string, hashedPassword: string): Promise<boolean>;
    createForgotPassToken(userId: string, email: string): Promise<string>;
    verifyForgotPassToken(token: string): Promise<any>;
    /** Ends every session of the user: refresh tokens stop working. */
    revokeSessions(userId: string): Promise<void>;
    verifyEmailToken(token: string): Promise<any>;
    createEmailToken(userId: string, email: string): Promise<string>;
}
