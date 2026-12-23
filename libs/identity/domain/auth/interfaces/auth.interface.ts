import { AuthProvider } from '@libs/core/domain/enums';

import { IUser } from '../../user/interfaces/user.interface';

export interface IAuth {
    uuid: string;
    user?: IUser;
    refreshToken: string;
    used: boolean;
    expiryDate: Date;
    rotatedAt?: Date | null;
    authDetails?: any;
    authProvider: AuthProvider;
}
