import { HumanReviewReconciliationService } from '@libs/platform/application/services/human-review-reconciliation.service';
import { Module, forwardRef } from '@nestjs/common';

import { AuthIntegrationModule } from '@libs/integrations/modules/authIntegration.module';
import { IntegrationConfigCoreModule } from '@libs/integrations/modules/config-core.module';
import { IntegrationCoreModule } from '@libs/integrations/modules/integrations-core.module';
import { AzureReposModule } from './azure-repos.module';
import { BitbucketModule } from './bitbucket.module';
import { ForgejoModule } from './forgejo.module';
import { GithubModule } from './github.module';
import { GitlabModule } from './gitlab.module';

import { AgentsModule } from '@libs/agents/modules/agents.module';
import { CodebaseModule } from '@libs/code-review/modules/codebase.module';
import { PullRequestMessagesModule } from '@libs/code-review/modules/pullRequestMessages.module';
import { PermissionsModule } from '@libs/identity/modules/permissions.module';
import { OrganizationParametersModule } from '@libs/organization/modules/organizationParameters.module';
import { ParametersModule } from '@libs/organization/modules/parameters.module';
import { TeamModule } from '@libs/organization/modules/team.module';
import { OrganizationModule } from '@libs/organization/modules/organization.module';
import { PlatformDataModule } from '@libs/platformData/platformData.module';
import CodeManagementUseCases from '../application/use-cases/codeManagement';
import { AzureReposPullRequestHandler } from '../infrastructure/webhooks/azure/azureReposPullRequest.handler';
import { BitbucketPullRequestHandler } from '../infrastructure/webhooks/bitbucket/bitbucketPullRequest.handler';
import { ForgejoPullRequestHandler } from '../infrastructure/webhooks/forgejo/forgejoPullRequest.handler';
import { GitHubPullRequestHandler } from '../infrastructure/webhooks/github/githubPullRequest.handler';
import { GithubChecksService } from '../infrastructure/adapters/services/github/github-checks.service';
import { GitLabMergeRequestHandler } from '../infrastructure/webhooks/gitlab/gitlabPullRequest.handler';

import { BusinessLogicPublisher } from '../application/services/business-logic-publisher.service';
import { BusinessLogicReplies } from '../application/services/business-logic-replies.service';
import { BusinessLogicRecheckService } from '../application/services/business-logic-recheck.service';
import { OrganizationMemberListService } from '../application/services/organization-member-list.service';
import { WebhookContextService } from '../application/services/webhook-context.service';
import { RepositoryConnectionService } from '../application/services/repository-sync/repository-connection.service';
import { DistributedLockService } from '@libs/core/workflow/infrastructure/distributed-lock.service';
import { RepositoryWebhookUpgradeService } from '../application/services/repository-webhook-upgrade.service';
import { WebhookSecretUpgradeService } from '../application/services/webhook-secret-upgrade.service';
import { GetConnectionsUseCase } from '../application/use-cases/integrations/get-connections.use-case';
import { UpdateConnectionUseCase } from '../application/use-cases/integrations/update-connection.use-case';
import { GetOrganizationLanguageUseCase } from '../application/use-cases/organization/get-organization-language.use-case';
import { PlatformCoreModule } from './platform-core.module';

import { AutomationModule } from '@libs/automation/modules/automation.module';
import { LicenseModule } from '@libs/ee/license/license.module';
import { ConnectionAccessModule } from '@libs/identity/modules/connection-access.module';
import { ConnectionBillingService } from '../application/services/billing/connection-billing.service';
import { PermissionValidationModule } from '@libs/ee/shared/permission-validation.module';
import { CodeReviewConfigurationModule } from '@libs/code-review/modules/code-review-configuration.module';
import { WorkflowModule } from '@libs/core/workflow/modules/workflow.module';
import { IssuesModule } from '@libs/issues/issues.module';
import { KodyRulesModule } from '@libs/kodyRules/modules/kodyRules.module';
import { McpCoreModule } from '@libs/mcp-server/mcp-core.module';
import { SandboxModule } from '@libs/sandbox/modules/sandbox.module';

@Module({
    imports: [
        PlatformCoreModule,
        forwardRef(() => IntegrationCoreModule),
        forwardRef(() => IntegrationConfigCoreModule),
        forwardRef(() => AuthIntegrationModule),
        GithubModule,
        GitlabModule,
        BitbucketModule,
        AzureReposModule,
        ForgejoModule,
        forwardRef(() => AgentsModule),
        forwardRef(() => OrganizationParametersModule),
        forwardRef(() => TeamModule),
        forwardRef(() => OrganizationModule),
        forwardRef(() => ParametersModule),
        forwardRef(() => PlatformDataModule),
        PermissionsModule,
        forwardRef(() => PullRequestMessagesModule),
        forwardRef(() => CodebaseModule),
        forwardRef(() => AutomationModule),
        WorkflowModule.register({ type: 'webhook' }),
        forwardRef(() => KodyRulesModule),
        forwardRef(() => IssuesModule),
        forwardRef(() => McpCoreModule),
        forwardRef(() => CodeReviewConfigurationModule),
        forwardRef(() => SandboxModule),
        forwardRef(() => LicenseModule),
        ConnectionAccessModule,
        forwardRef(() => PermissionValidationModule),
    ],
    providers: [
        HumanReviewReconciliationService,
        ...CodeManagementUseCases,
        GetConnectionsUseCase,
        UpdateConnectionUseCase,
        GetOrganizationLanguageUseCase,
        OrganizationMemberListService,
        WebhookContextService,
        RepositoryConnectionService,
        ConnectionBillingService,
        DistributedLockService,
        RepositoryWebhookUpgradeService,
        GithubChecksService,
        WebhookSecretUpgradeService,
        BusinessLogicPublisher,
        BusinessLogicReplies,
        BusinessLogicRecheckService,
        AzureReposPullRequestHandler,
        GitHubPullRequestHandler,
        GitLabMergeRequestHandler,
        BitbucketPullRequestHandler,
        ForgejoPullRequestHandler,
        {
            provide: 'AZURE_REPOS_WEBHOOK_HANDLER',
            useExisting: AzureReposPullRequestHandler,
        },
        {
            provide: 'GITHUB_WEBHOOK_HANDLER',
            useExisting: GitHubPullRequestHandler,
        },
        {
            provide: 'GITLAB_WEBHOOK_HANDLER',
            useExisting: GitLabMergeRequestHandler,
        },
        {
            provide: 'BITBUCKET_WEBHOOK_HANDLER',
            useExisting: BitbucketPullRequestHandler,
        },
        {
            provide: 'FORGEJO_WEBHOOK_HANDLER',
            useExisting: ForgejoPullRequestHandler,
        },
    ],
    exports: [
        GithubChecksService,
        RepositoryWebhookUpgradeService,
        HumanReviewReconciliationService,
        PlatformCoreModule,
        GithubModule,
        ...CodeManagementUseCases,
        GetConnectionsUseCase,
        UpdateConnectionUseCase,
        GetOrganizationLanguageUseCase,
        OrganizationMemberListService,
        WebhookContextService,
        RepositoryConnectionService,
        ConnectionBillingService,
        BusinessLogicPublisher,
        BusinessLogicRecheckService,
        'AZURE_REPOS_WEBHOOK_HANDLER',
        'GITHUB_WEBHOOK_HANDLER',
        'GITLAB_WEBHOOK_HANDLER',
        'BITBUCKET_WEBHOOK_HANDLER',
        'FORGEJO_WEBHOOK_HANDLER',
    ],
})
export class PlatformModule {}
