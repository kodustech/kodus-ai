import { AutomationStatus } from '@libs/automation/domain/automation/enum/automation-status';
import { PipelineReasons } from '@libs/core/infrastructure/pipeline/constants/pipeline-reasons.const';
import { StageMessageHelper } from '@libs/core/infrastructure/pipeline/utils/stage-message.helper';
import { codeHostLabel } from '@libs/code-review/infrastructure/adapters/services/code-host-credential-alert.service';
import { codeHostCredentialRefusal } from '@libs/platform/infrastructure/adapters/services/code-host-credential-refusal';

import { CodeReviewPipelineContext } from '../context/code-review-pipeline.context';

/**
 * The run's status when the git host refused the stored credential on a read
 * the review needs, or undefined for any other error. A stage that threw
 * instead would let the next stage hit the same refusal and record its own,
 * unrelated reason.
 */
export function credentialRefusalSkip(
    context: CodeReviewPipelineContext,
    error: unknown,
    /** The refused read, as the run's reason names it. */
    read: string,
):
    | {
          status: 401 | 403;
          statusInfo: { status: AutomationStatus; message: string };
      }
    | undefined {
    const refusal = codeHostCredentialRefusal(error);
    if (!refusal) {
        return undefined;
    }
    return {
        status: refusal.status,
        statusInfo: {
            status: AutomationStatus.SKIPPED,
            message: StageMessageHelper.skippedWithReason(
                PipelineReasons.CODE_HOST.CREDENTIAL_REJECTED,
                `${codeHostLabel(context.platformType)} answered HTTP ${refusal.status} to ${read}`,
            ),
        },
    };
}

/** What the alert needs to know about the refused read. */
export function credentialRefusalReport(
    context: CodeReviewPipelineContext,
    status: 401 | 403,
    stage: string,
) {
    return {
        organizationAndTeamData: context.organizationAndTeamData,
        platformType: context.platformType,
        status,
        // Only what the alert routes and names by.
        repository: context.repository
            ? {
                  id: context.repository.id,
                  name: context.repository.name,
                  fullName: context.repository.fullName,
              }
            : undefined,
        prNumber: context.pullRequest?.number,
        prUrl: context.pullRequest?.url,
        stage,
    };
}
