import { Injectable } from '@nestjs/common';
import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { HumanReviewReconciliationService } from '@libs/platform/application/services/human-review-reconciliation.service';

@Injectable()
export class HumanReviewLabelCron {
    constructor(
        private readonly reconciliation: HumanReviewReconciliationService,
    ) {}

    @GatedCron('* * * * *', {
        name: 'RECONCILE HUMAN REVIEW LABELS',
        waitForCompletion: true,
    })
    async run() {
        await this.reconciliation.retryDue();
    }
}
