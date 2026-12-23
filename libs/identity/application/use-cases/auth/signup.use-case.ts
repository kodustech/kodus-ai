import { createLogger } from '@libs/core/log/logger';
import { EMAIL_PROOF } from '@libs/identity/domain/user/email-proof';
import {
    BadRequestException,
    ForbiddenException,
    Inject,
    Injectable,
} from '@nestjs/common';
import { isDisposableEmail } from 'disposable-email-domains-js';

import { isSimpleEmailFormat } from '@libs/identity/domain/email-address';

import { environment } from '@libs/ee/configs/environment';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { DuplicateRecordException } from '@libs/core/infrastructure/filters/duplicate-record.exception';
import { EmailService } from '@libs/common/email/services/email.service';
import { generateRandomOrgName } from '@libs/common/utils/helpers';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';
import { Role } from '@libs/identity/domain/permissions/enums/permissions.enum';
import {
    USER_SERVICE_TOKEN,
    IUsersService,
} from '@libs/identity/domain/user/contracts/user.service.contract';
import { IUser } from '@libs/identity/domain/user/interfaces/user.interface';
import {
    ACCOUNT_ADMISSION_ERROR,
    isInviteOnlyInstance,
} from '@libs/identity/domain/user/account-admission';
import {
    ORGANIZATION_SERVICE_TOKEN,
    IOrganizationService,
} from '@libs/organization/domain/organization/contracts/organization.service.contract';
import {
    ITeamService,
    TEAM_SERVICE_TOKEN,
} from '@libs/organization/domain/team/contracts/team.service.contract';
import { sanitizeFirstTouch } from '@libs/organization/domain/organization/first-touch';
import { ITeam } from '@libs/organization/domain/team/interfaces/team.interface';
import {
    ITeamMemberService,
    TEAM_MEMBERS_SERVICE_TOKEN,
} from '@libs/organization/domain/teamMembers/contracts/teamMembers.service.contracts';
import { TeamMemberRole } from '@libs/organization/domain/teamMembers/enums/teamMemberRole.enum';

import { CreateProfileUseCase } from '../profile/create.use-case';
import { CreateTeamUseCase } from '@libs/organization/application/use-cases/team/create.use-case';
import { SignUpDTO } from '@libs/identity/dtos/create-user-organization.dto';

/** Read by the web signup form to put the message on the email field. */
export const DISPOSABLE_EMAIL_ERROR_KEY = 'DISPOSABLE_EMAIL';

export const DISPOSABLE_EMAIL_MESSAGE =
    'Disposable email addresses cannot be used to sign up. Use your work or personal email.';

export interface SignUpOptions {
    /** SSO: the company IdP attests the person and the address. */
    preVerified?: boolean;
    /**
     * The caller proved the person owns `email` (an OAuth provider that
     * verified it). Records the proof; unlike `preVerified`, it exempts the
     * address from no sign-up rule.
     */
    emailProven?: boolean;
    /**
     * Existing organization the account joins. Only for callers that already
     * proved membership (SSO); the public signup body cannot carry it.
     */
    organizationId?: string;
}

@Injectable()
export class SignUpUseCase implements IUseCase {
    private readonly logger = createLogger(SignUpUseCase.name);
    constructor(
        @Inject(ORGANIZATION_SERVICE_TOKEN)
        private readonly organizationService: IOrganizationService,
        @Inject(USER_SERVICE_TOKEN)
        private readonly usersService: IUsersService,
        @Inject(TEAM_MEMBERS_SERVICE_TOKEN)
        private readonly teamMembersService: ITeamMemberService,
        @Inject(TEAM_SERVICE_TOKEN)
        private readonly teamService: ITeamService,
        private readonly createProfileUseCase: CreateProfileUseCase,
        private readonly createTeamUseCase: CreateTeamUseCase,
        private readonly emailService: EmailService,
        private readonly telemetry: TelemetryService,
    ) {}

    public async execute(
        payload: SignUpDTO,
        options?: SignUpOptions,
    ): Promise<Partial<IUser>> {
        const { email, password, name, firstTouch } = payload;
        const organizationId = options?.organizationId;

        // Every way in (the form, an OAuth provider, the organization's
        // IdP) creates the account here, so the address shape is checked
        // here too: exactly one `@`.
        if (!isSimpleEmailFormat(email)) {
            throw new BadRequestException('A valid email is required');
        }

        // Cloud only: a self-hosted admin creates whatever accounts they want.
        // SSO (preVerified) is exempt — its email comes from the company IdP.
        // Checked before the duplicate lookup so the answer says nothing about
        // whether the address already has an account.
        if (
            environment.API_CLOUD_MODE &&
            !options?.preVerified &&
            isDisposableEmail(
                String(email ?? '')
                    .trim()
                    .toLowerCase(),
            )
        ) {
            this.logger.warn({
                message: 'Refused sign up with a disposable email domain',
                context: SignUpUseCase.name,
                metadata: { domain: String(email).split('@').pop() },
            });
            throw new BadRequestException({
                message: DISPOSABLE_EMAIL_MESSAGE,
                error_key: DISPOSABLE_EMAIL_ERROR_KEY,
            });
        }

        try {
            const userExists = await this.checkIfUserAlreadyExists(email);
            if (userExists) {
                throw new DuplicateRecordException(
                    'User already exists',
                    'DUPLICATE_USER_EMAIL',
                );
            }

            // An invite-only instance creates accounts only through an
            // invitation or the organization's SSO (which passes the
            // organization). Its first account is the exception: someone has
            // to create the organization the others are invited into.
            if (
                !organizationId &&
                isInviteOnlyInstance() &&
                (await this.usersService.count({})) > 0
            ) {
                throw new ForbiddenException({
                    message:
                        'Sign-up on this instance is by invitation only. Ask an admin of your organization for an invite.',
                    error_key: ACCOUNT_ADMISSION_ERROR.INVITE_ONLY,
                });
            }

            const emailProven =
                !!options?.preVerified || !!options?.emailProven;
            const status =
                emailProven || !environment.API_CLOUD_MODE
                    ? STATUS.ACTIVE
                    : STATUS.PENDING;
            const user: Omit<IUser, 'uuid'> = {
                email,
                password,
                role: Role.CONTRIBUTOR,
                status,
                emailVerifiedAt: emailProven ? new Date() : null,
                emailVerifiedBy: !emailProven
                    ? null
                    : options?.preVerified
                      ? EMAIL_PROOF.SSO
                      : EMAIL_PROOF.OAUTH,
                organization: {
                    name: generateRandomOrgName(name),
                },
            };

            if (organizationId && organizationId.length > 0) {
                user.organization = await this.organizationService.findOne({
                    uuid: organizationId,
                });
            } else {
                const orgExists = await this.checkIfOrganizationAlreadyExists(
                    user.organization.name,
                );

                if (orgExists) {
                    throw new DuplicateRecordException(
                        'Organization with this name already exists',
                    );
                }

                user.role = Role.OWNER;
                user.status = STATUS.ACTIVE;
                // First touch is recorded only here, in the insert that creates
                // the organization: joining an existing one never changes it.
                user.organization =
                    await this.organizationService.createOrganizationWithTenant(
                        {
                            ...user.organization,
                            firstTouch: sanitizeFirstTouch(firstTouch),
                        },
                    );
            }

            if (!user.organization) {
                throw new Error('Organization not found');
            }

            const createdUser = await this.usersService.register(user);

            if (!createdUser) {
                throw new Error('User creation failed');
            }

            await this.createProfileUseCase.execute({
                user: { uuid: createdUser.uuid },
                name,
            });

            let team: ITeam;
            const isOwner = user.role === Role.OWNER;
            if (isOwner) {
                team = await this.createTeamUseCase.execute({
                    teamName: `${name} - team`,
                    organizationId: createdUser.organization.uuid,
                    organizationName: createdUser.organization.name,
                    actorUserId: createdUser.uuid,
                });

                if (!team) {
                    throw new Error('Team creation failed');
                }
            } else {
                team = await this.teamService.findOne({
                    organization: {
                        uuid: createdUser.organization.uuid,
                    },
                });

                if (!team) {
                    throw new Error('Team not found for the organization');
                }
            }

            const member = await this.teamMembersService.create({
                user: createdUser,
                name,
                organization: createdUser.organization,
                team,
                teamRole: isOwner
                    ? TeamMemberRole.TEAM_LEADER
                    : TeamMemberRole.MEMBER,
                status: isOwner || !!options?.preVerified,
            });

            if (!member) {
                throw new Error('Failed to create team member');
            }

            void this.emailService.createContact({ email, name }, this.logger);

            void this.telemetry.userSignedUp({
                userId: createdUser.uuid,
                email,
                name,
                organizationId: createdUser.organization.uuid,
                organizationName: createdUser.organization.name,
                teamId: team.uuid,
                teamName: team.name,
            });

            return createdUser.toObject();
        } catch (error) {
            this.logger.error({
                message: 'Error during sign up',
                error,
                context: SignUpUseCase.name,
                metadata: {
                    name,
                    email,
                    organizationId,
                },
                serviceName: SignUpUseCase.name,
            });

            throw error;
        }
    }

    private checkIfUserAlreadyExists(email: string): Promise<boolean> {
        // An address that differs only in letter case is the account it
        // already has. A failed lookup rejects and stops the sign-up.
        return this.usersService.existsByEmailIgnoringCase(email);
    }

    private async checkIfOrganizationAlreadyExists(
        organizationName: string,
    ): Promise<boolean> {
        const existingOrganization = await this.organizationService.findOne({
            name: organizationName,
        });

        return !!existingOrganization;
    }
}
