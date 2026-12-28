import type { UserRole, UserStatus } from "@enums";
import type { Organization } from "@services/teams/types";

export interface User {
    uuid: string;
    email: string;
    emailVerifiedAt?: string | null;
    emailVerificationRequired?: boolean;
    role: UserRole;
    status: UserStatus;
    organization: Organization;
    teamMember: Array<{
        uuid: string;
        status: boolean;
        name: string;
        avatar?: string;
        createdAt: Date;
    }>;
}
