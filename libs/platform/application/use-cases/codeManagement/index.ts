import { AutoRevokeRemovedLicenseSeatsUseCase } from './auto-revoke-removed-license-seats.use-case';
import { BackfillAstGraphBuildUseCase } from './backfill-ast-graph-build.use-case';
import { CarryReviewCheckToMergeQueueUseCase } from './carry-review-check-to-merge-queue.use-case';
import { ChatWithKodyFromGitUseCase } from './chatWithKodyFromGit.use-case';
import { CreateIntegrationUseCase } from './create-integration.use-case';
import { CreatePRCodeReviewUseCase } from './create-prs-code-review.use-case';
import { CreateRepositoriesUseCase } from './create-repositories';
import { DeleteIntegrationAndRepositoriesUseCase } from './delete-integration-and-repositories.use-case';
import { DeleteIntegrationUseCase } from './delete-integration.use-case';
import { FinishOnboardingUseCase } from './finish-onboarding.use-case';
import { GetCodeManagementMemberListUseCase } from './get-code-management-members-list.use-case';
import { GetCurrentCodeManagementUserUseCase } from './get-current-code-management-user.use-case';
import { GetMemberLabelsUseCase } from './get-member-labels.use-case';
import { GetPRsByRepoUseCase } from './get-prs-repo.use-case';
import { GetPRsUseCase } from './get-prs.use-case';
import { GetRepositoriesUseCase } from './get-repositories';
import { GetRepositoryTreeByDirectoryUseCase } from './get-repository-tree-by-directory.use-case';
import { GetSelectedRepositoriesUseCase } from './get-selected-repositories.use-case';
import { GetWebhookCreationFailuresUseCase } from './get-webhook-creation-failures.use-case';
import { GetWebhookStatusUseCase } from './get-webhook-status.use-case';
import { PruneRemovedLicenseSeatsUseCase } from './prune-removed-license-seats.use-case';
import { ReceiveWebhookUseCase } from './receiveWebhook.use-case';
import { SearchCodeManagementUsersUseCase } from './search-code-management-users.use-case';
import { TriggerBusinessValidationUseCase } from './trigger-business-validation.use-case';
import { GetBusinessLogicIntentPullRequestsUseCase } from './get-business-logic-intent-pull-requests.use-case';
import { GetBusinessLogicIntentUseCase } from './get-business-logic-intent.use-case';
import { GetPullRequestBusinessLogicUseCase } from './get-pull-request-business-logic.use-case';
import { UpdateAutoLicenseAllowedUsersUseCase } from './update-auto-license-allowed-users.use-case';
import {
    GetRepositorySelectionUseCase,
    PreviewAllRepositoriesUseCase,
    SetRepositorySelectionUseCase,
} from './repository-selection.use-cases';
import { SyncAllRepositoriesUseCase } from './sync-all-repositories.use-case';
import {
    GetFixedEgressIpUseCase,
    SetFixedEgressIpUseCase,
} from './egress-fixed-ip.use-cases';

export default [
    CarryReviewCheckToMergeQueueUseCase,
    GetCodeManagementMemberListUseCase,
    GetMemberLabelsUseCase,
    CreateIntegrationUseCase,
    CreateRepositoriesUseCase,
    BackfillAstGraphBuildUseCase,
    GetRepositoriesUseCase,
    GetSelectedRepositoriesUseCase,
    ChatWithKodyFromGitUseCase,
    ReceiveWebhookUseCase,
    GetPRsUseCase,
    CreatePRCodeReviewUseCase,
    FinishOnboardingUseCase,
    DeleteIntegrationUseCase,
    DeleteIntegrationAndRepositoriesUseCase,
    GetRepositoryTreeByDirectoryUseCase,
    GetPRsByRepoUseCase,
    GetWebhookStatusUseCase,
    GetWebhookCreationFailuresUseCase,
    SearchCodeManagementUsersUseCase,
    GetCurrentCodeManagementUserUseCase,
    TriggerBusinessValidationUseCase,
    GetBusinessLogicIntentPullRequestsUseCase,
    GetBusinessLogicIntentUseCase,
    GetPullRequestBusinessLogicUseCase,
    UpdateAutoLicenseAllowedUsersUseCase,
    PruneRemovedLicenseSeatsUseCase,
    AutoRevokeRemovedLicenseSeatsUseCase,
    SyncAllRepositoriesUseCase,
    GetRepositorySelectionUseCase,
    SetRepositorySelectionUseCase,
    PreviewAllRepositoriesUseCase,
    GetFixedEgressIpUseCase,
    SetFixedEgressIpUseCase,
];
