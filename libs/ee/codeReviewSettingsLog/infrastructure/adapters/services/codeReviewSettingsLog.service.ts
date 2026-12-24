import { Inject, Injectable } from '@nestjs/common';

// Handlers
import { KodyRuleLogParams, KodyRulesLogHandler } from './kodyRulesLog.handler';
import {
    CodeReviewConfigLogHandler,
    CodeReviewConfigLogParams,
} from './codeReviewConfigLog.handler';
import {
    RepositoriesLogHandler,
    RepositoriesLogParams,
    RepositoryConfigRemovalParams,
    DirectoryConfigRemovalParams,
} from './repositoriesLog.handler';
import {
    IntegrationLogHandler,
    IntegrationLogParams,
} from './integrationLog.handler';
import {
    UserStatusLogHandler,
    UserStatusLogParams,
} from './userStatusLog.handler';
import {
    PullRequestMessagesLogHandler,
    PullRequestMessagesLogParams,
} from './pullRequestMessageLog.handler';
import {
    UserInviteLogHandler,
    UserInviteLogParams,
} from './userInviteLog.handler';
import {
    UserManagementLogHandler,
    UserRoleChangeLogParams,
    UserRepoAccessLogParams,
} from './userManagementLog.handler';
import {
    OrgSettingsLogHandler,
    OrgSettingsLogParams,
} from './orgSettingsLog.handler';
import { CliKeyLogHandler, CliKeyLogParams } from './cliKeyLog.handler';
import { ICodeReviewSettingsLogService } from '@libs/ee/codeReviewSettingsLog/domain/contracts/codeReviewSettingsLog.service.contract';
import {
    CODE_REVIEW_SETTINGS_LOG_REPOSITORY_TOKEN,
    ICodeReviewSettingsLogRepository,
} from '@libs/ee/codeReviewSettingsLog/domain/contracts/codeReviewSettingsLog.repository.contract';
import { ICodeReviewSettingsLog } from '@libs/ee/codeReviewSettingsLog/domain/interfaces/codeReviewSettingsLog.interface';
import { CodeReviewSettingsLogEntity } from '@libs/ee/codeReviewSettingsLog/domain/entities/codeReviewSettingsLog.entity';

@Injectable()
export class CodeReviewSettingsLogService implements ICodeReviewSettingsLogService {
    constructor(
        @Inject(CODE_REVIEW_SETTINGS_LOG_REPOSITORY_TOKEN)
        private readonly codeReviewSettingsLogRepository: ICodeReviewSettingsLogRepository,
        private readonly kodyRulesLogHandler: KodyRulesLogHandler,
        private readonly codeReviewConfigLogHandler: CodeReviewConfigLogHandler,
        private readonly repositoriesLogHandler: RepositoriesLogHandler,
        private readonly integrationLogHandler: IntegrationLogHandler,
        private readonly userStatusLogHandler: UserStatusLogHandler,
        private readonly pullRequestMessagesLogHandler: PullRequestMessagesLogHandler,
        private readonly userInviteLogHandler: UserInviteLogHandler,
        private readonly userManagementLogHandler: UserManagementLogHandler,
        private readonly orgSettingsLogHandler: OrgSettingsLogHandler,
        private readonly cliKeyLogHandler: CliKeyLogHandler,
    ) {}

    // Every plan writes its entries: the Cockpit timeline reads them to mark
    // config changes (#2964). Reading the audit log itself stays an
    // enterprise feature (EnterpriseTierGuard on CodeReviewSettingLogController).

    async create(
        codeReviewSettingsLog: Omit<ICodeReviewSettingsLog, 'uuid'>,
    ): Promise<CodeReviewSettingsLogEntity> {
        return this.codeReviewSettingsLogRepository.create(
            codeReviewSettingsLog,
        );
    }

    async find(
        filter?: Partial<ICodeReviewSettingsLog>,
    ): Promise<CodeReviewSettingsLogEntity[]> {
        return this.codeReviewSettingsLogRepository.find(filter);
    }

    async findPage(
        filter: Record<string, unknown>,
        options: { skip: number; limit: number },
    ): Promise<{ logs: CodeReviewSettingsLogEntity[]; total: number }> {
        return this.codeReviewSettingsLogRepository.findPage(filter, options);
    }

    async findByOrganizationInRange(
        organizationId: string,
        from: Date,
        to: Date,
    ): Promise<CodeReviewSettingsLogEntity[]> {
        return this.codeReviewSettingsLogRepository.findByOrganizationInRange(
            organizationId,
            from,
            to,
        );
    }

    // Kody Rules
    public async registerKodyRulesLog(
        params: KodyRuleLogParams,
    ): Promise<void> {
        await this.kodyRulesLogHandler.logKodyRuleAction(params);
    }

    // Code Review Config
    public async registerCodeReviewConfigLog(
        params: CodeReviewConfigLogParams,
    ): Promise<void> {
        await this.codeReviewConfigLogHandler.logCodeReviewConfig(params);
    }

    // Repositories
    public async registerRepositoriesLog(
        params: RepositoriesLogParams,
    ): Promise<void> {
        await this.repositoriesLogHandler.logRepositoriesAction(params);
    }

    public async registerRepositoryConfigurationRemoval(
        params: RepositoryConfigRemovalParams,
    ): Promise<void> {
        await this.repositoriesLogHandler.logRepositoryConfigurationRemoval(
            params,
        );
    }

    public async registerDirectoryConfigurationRemoval(
        params: DirectoryConfigRemovalParams,
    ): Promise<void> {
        await this.repositoriesLogHandler.logDirectoryConfigurationRemoval(
            params,
        );
    }

    // Integrations
    public async registerIntegrationLog(
        params: IntegrationLogParams,
    ): Promise<void> {
        await this.integrationLogHandler.logIntegrationAction(params);
    }

    // User Status
    public async registerUserStatusLog(
        params: UserStatusLogParams,
    ): Promise<void> {
        await this.userStatusLogHandler.logUserStatusChanges(params);
    }

    // Pull Request Messages
    public async registerPullRequestMessagesLog(
        params: PullRequestMessagesLogParams,
    ): Promise<void> {
        await this.pullRequestMessagesLogHandler.logPullRequestMessagesAction(
            params,
        );
    }

    // User Invite
    public async registerUserInviteLog(
        params: UserInviteLogParams,
    ): Promise<void> {
        await this.userInviteLogHandler.logUserInviteAction(params);
    }

    // User Role Change
    public async registerUserRoleChangeLog(
        params: UserRoleChangeLogParams,
    ): Promise<void> {
        await this.userManagementLogHandler.logUserRoleChange(params);
    }

    // User Repository Access
    public async registerUserRepoAccessLog(
        params: UserRepoAccessLogParams,
    ): Promise<void> {
        await this.userManagementLogHandler.logUserRepoAccessChange(params);
    }

    // Organization Settings (Auto-Join, Timezone)
    public async registerOrgSettingsLog(
        params: OrgSettingsLogParams,
    ): Promise<void> {
        await this.orgSettingsLogHandler.logOrgSettingsChange(params);
    }

    // CLI Keys
    public async registerCliKeyLog(params: CliKeyLogParams): Promise<void> {
        await this.cliKeyLogHandler.logCliKeyAction(params);
    }
}
