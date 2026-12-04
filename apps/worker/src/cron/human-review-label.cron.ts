import { Injectable } from '@nestjs/common';
import { GatedCron } from '@libs/core/infrastructure/services/cron-run-gate';
import { HumanReviewLabelsService } from '@libs/platform/application/services/human-review-labels.service';

@Injectable()
export class HumanReviewLabelCron {
    constructor(private readonly labels: HumanReviewLabelsService) {}

    @GatedCron('* * * * *', {
        name: 'RECONCILE HUMAN REVIEW LABELS',
        waitForCompletion: true,
    })
    async run() {
        await this.labels.retryDue();
    }
}
