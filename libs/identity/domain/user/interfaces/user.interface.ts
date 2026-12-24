import type { EmailProof } from '../email-proof';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '../../permissions/enums/permissions.enum';
import { IPermissions } from '../../permissions/types/permissions.types';

export interface IUser<TOrg = any, TTeamMember = any> {
    uuid: string;
    password: string;
    email: string;
    status: STATUS;
    /** When the account proved it owns `email`; null when it never did. */
    emailVerifiedAt?: Date | null;
    emailVerifiedBy?: EmailProof | null;
    role: Role;
    organization?: Partial<TOrg> | null;
    teamMember?: Partial<TTeamMember>[] | null;
    permissions?: Partial<IPermissions<IUser<TOrg, TTeamMember>>> | null;
}
