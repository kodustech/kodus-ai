import {
    COMMENT_MANAGER_SERVICE_TOKEN,
    ICommentManagerService,
} from '@libs/code-review/domain/contracts/CommentManagerService.contract';
import { ParametersKey } from '@libs/core/domain/enums';
import { SummaryConfig } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import { PreviewPrSummaryDto } from '@libs/organization/dtos/preview-pr-summary.dto';
import { CodeManagementService } from '@libs/platform/infrastructure/adapters/services/codeManagement.service';
import {
    IIntegrationConfigService,
    INTEGRATION_CONFIG_SERVICE_TOKEN,
} from '@libs/integrations/domain/integrationConfigs/contracts/integration-config.service.contracts';
import {
    selectedRepositoriesOf,
    selectedRepositoryById,
} from '@libs/integrations/domain/integrations/utils/selected-repositories';
import {
    classifyLLMError,
    getClassification,
} from '@libs/llm/error-classifier';
import {
    BadGatewayException,
    Inject,
    Injectable,
    NotFoundException,
} from '@nestjs/common';

@Injectable()
export class PreviewPrSummaryUseCase {
    constructor(
        @Inject(COMMENT_MANAGER_SERVICE_TOKEN)
        private readonly commentManagerService: ICommentManagerService,

        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService: IParametersService,

        private readonly codeManagementService: CodeManagementService,

        @Inject(INTEGRATION_CONFIG_SERVICE_TOKEN)
        private readonly integrationConfigService: IIntegrationConfigService,
    ) {}

    async execute(body: PreviewPrSummaryDto & { organizationId: string }) {
        const {
            prNumber,
            organizationId,
            teamId,
            behaviourForExistingDescription,
            customInstructions,
        } = body;

        // The pull request is read from the repository the workspace
        // selected with this id, on the connection it is selected on; the
        // rest of what the request says about the repository is not used.
        const selected = selectedRepositoryById(
            await selectedRepositoriesOf(this.integrationConfigService, {
                organizationId,
                teamId,
            }),
            body.repository?.id,
        );

        if (!selected) {
            throw new NotFoundException('Pull request not found');
        }

        const repository = {
            id: String(selected.repository.id),
            name: selected.repository.name,
        };
        const organizationAndTeamData = {
            organizationId,
            teamId,
        };
        const connectionTeamData = {
            ...organizationAndTeamData,
            integrationId: selected.integrationId,
        };

        const pullRequest =
            await this.codeManagementService.getPullRequestByNumber({
                organizationAndTeamData: connectionTeamData,
                repository,
                prNumber: Number(prNumber),
            });

        if (!pullRequest) {
            throw new NotFoundException('Pull request not found');
        }

        const prFiles =
            await this.codeManagementService.getFilesByPullRequestId({
                organizationAndTeamData: connectionTeamData,
                repository,
                prNumber: Number(prNumber),
            });

        if (!prFiles?.length) {
            throw new NotFoundException('Pull request not found');
        }

        const files = prFiles.map((file) => ({
            filename: file.filename,
            patch: file.patch,
            status: file.status,
        }));

        const languageResultPrompt = await this.parametersService.findByKey(
            ParametersKey.LANGUAGE_CONFIG,
            organizationAndTeamData,
        );

        const summaryConfig: SummaryConfig = {
            behaviourForExistingDescription: behaviourForExistingDescription,
            customInstructions: customInstructions,
            generatePRSummary: true,
        };

        // Resolve the platform so the prompt can hint the per-platform
        // PR-description size limit. Failure to resolve isn't fatal —
        // the soft hint just gets skipped and `fitPRDescription` still
        // truncates at the adapter boundary if needed.
        const platformType =
            await this.codeManagementService.getTypeIntegration(
                connectionTeamData,
            );

        try {
            return await this.commentManagerService.generateSummaryPR(
                pullRequest,
                repository,
                files,
                organizationAndTeamData,
                languageResultPrompt?.configValue ?? 'en-US',
                summaryConfig,
                false,
                true,
                undefined,
                platformType ?? undefined,
            );
        } catch (error) {
            // generateSummaryPR throws on provider failure (it used to swallow
            // it into a null that rendered as a blank preview). Translate it
            // into a 502 carrying the classified reason so the settings screen
            // can tell the user their model config is broken.
            const { friendlyMessage } =
                getClassification(error) ?? classifyLLMError(error);

            throw new BadGatewayException(
                `Could not generate the summary preview: ${friendlyMessage}`,
            );
        }
    }
}
