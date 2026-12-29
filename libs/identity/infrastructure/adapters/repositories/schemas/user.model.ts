import type { EmailProof } from '@libs/identity/domain/user/email-proof';
import {
    Column,
    Entity,
    Index,
    JoinColumn,
    ManyToOne,
    OneToMany,
    OneToOne,
} from 'typeorm';

import type { AuthModel } from './auth.model';
import type { OrganizationModel } from '@libs/organization/infrastructure/adapters/repositories/schemas/organization.model';
import type { PermissionsModel } from './permissions.model';
import type { ProfileModel } from './profile.model';
import type { TeamMemberModel } from '@libs/organization/infrastructure/adapters/repositories/schemas/teamMember.model';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import { CoreModel } from '@libs/core/infrastructure/repositories/model/typeOrm';

@Entity('users')
@Index('IDX_users_email', ['email'], { concurrent: true })
@Index('IDX_users_org_status', ['organization', 'status'], { concurrent: true })
// LOWER(email), for case-insensitive lookups. TypeORM cannot declare an
// expression index; migration UsersEmailLowerIndex2026121400000010 creates it.
@Index('IDX_users_email_lower', { synchronize: false })
export class UserModel extends CoreModel {
    @Column({ unique: true, nullable: false })
    email: string;

    @Column({ name: 'password', nullable: false })
    password: string;

    @Column({ type: 'enum', enum: Role, default: Role.OWNER })
    role: Role;

    @Column({ type: 'enum', enum: STATUS, default: STATUS.PENDING })
    status: STATUS;

    /**
     * When the account proved it owns `email`: a confirmation token opened,
     * an invitation accepted, or a sign-in through SSO or an OAuth provider
     * that vouches for the address. Null means nobody proved it, whatever the
     * status says: self-hosted activates password sign-ups without an email.
     */
    @Column({ name: 'email_verified_at', type: 'timestamptz', nullable: true })
    emailVerifiedAt: Date | null;

    /** How it was proved (email-proof.ts); null when not recorded. */
    @Column({
        name: 'email_verified_by',
        type: 'varchar',
        length: 16,
        nullable: true,
    })
    emailVerifiedBy: EmailProof | null;

    @OneToOne('ProfileModel', 'user')
    profile: ProfileModel[];

    @ManyToOne('OrganizationModel', 'users')
    @JoinColumn({ name: 'organization_id', referencedColumnName: 'uuid' })
    organization: OrganizationModel;

    @OneToMany('AuthModel', 'user')
    auth: AuthModel[];

    @OneToMany('TeamMemberModel', 'user')
    teamMember: TeamMemberModel[];

    @OneToOne('PermissionsModel', 'user')
    permissions: PermissionsModel;
}
