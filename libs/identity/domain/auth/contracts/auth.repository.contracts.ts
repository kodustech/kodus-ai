import { AuthModel } from '@libs/identity/infrastructure/adapters/repositories/schemas/auth.model';

import { AuthEntity } from '../entities/auth.entity';
import { IAuth } from '../interfaces/auth.interface';

export const AUTH_REPOSITORY_TOKEN = Symbol.for('AuthRepository');

export interface IAuthRepository {
    saveRefreshToken(auth: IAuth): Promise<AuthEntity | undefined>;

    /** True only for the request that exchanged the token. */
    spendRefreshToken(uuid: string): Promise<boolean>;

    /** Ends one session without recording a renewal. */
    endRefreshToken(uuid: string): Promise<void>;

    findRefreshToken(auth: Partial<IAuth>): Promise<AuthModel | undefined>;

    deactivateRefreshToken(auth: Partial<IAuth>): Promise<void>;

    /** Ends every session of the user; none of its earlier tokens reads as a replay afterwards. */
    revokeAllForUser(userId: string): Promise<void>;
}
