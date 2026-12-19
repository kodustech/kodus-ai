import { AutomationMessage } from '@libs/automation/domain/automation/enum/automation-status';

export interface IStageValidationResult {
    canProceed: boolean;
    details?: {
        reasonCode?: AutomationMessage;
        /** Copied to `statusInfo.reasonKey` when the stage skips. */
        reasonKey?: string;
        message: string;
        technicalReason?: string;
        metadata?: Record<string, any>;
    };
}
