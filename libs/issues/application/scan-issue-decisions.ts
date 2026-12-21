import {
    BadRequestException,
    Inject,
    Injectable,
    NotFoundException,
} from '@nestjs/common';
import { z } from 'zod';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { DecisionLog } from '@libs/security-scan/application/decision-log';
import { reviewBy } from '@libs/security-scan/domain/accepted-risk';
import {
    DECISION_CATEGORIES,
    actorOf,
    deriveState,
    historyView,
    mergeHistory,
    type DecisionActor,
    type EntryView,
} from '@libs/security-scan/domain/decision-state';
import { ISSUES_SERVICE_TOKEN } from '../domain/contracts/issues.service.contract';
import type { IssuesEntity } from '../domain/entities/issues.entity';
import {
    IssueSource,
    type IIssueDismissal,
} from '../domain/interfaces/issues.interface';
import type { IssuesService } from '../infrastructure/adapters/service/issues.service';

/**
 * A person's decision about a code finding of a deep scan: dismissed with a
 * category and a reason, and optionally a date after which it comes back, or
 * reopened. Each is an entry of the decision log; the issue keeps the last
 * dismissal beside its status so lists need no second read.
 */
@Injectable()
export class ScanIssueDecisions {
    constructor(
        @Inject(ISSUES_SERVICE_TOKEN)
        private readonly issues: IssuesService,
        private readonly log: DecisionLog,
    ) {}

    /** The issue, when it is a security-scan issue of the organization. */
    async load(organizationId: string, issueId: unknown) {
        const issue =
            typeof issueId === 'string' && issueId
                ? await this.issues.findById(issueId)
                : null;
        if (
            !issue ||
            !issue.repository?.id ||
            issue.organizationId !== organizationId ||
            issue.source !== IssueSource.SECURITY_SCAN
        )
            throw new NotFoundException('Issue not found');
        return issue;
    }

    private subjectOf(issue: IssuesEntity) {
        return {
            organizationId: issue.organizationId,
            repository: {
                platform: issue.repository.platform as string,
                host: issue.repository.host ?? '',
                id: issue.repository.id,
            },
            subject: { kind: 'issue' as const, key: issue.uuid },
        };
    }

    private async historyOf(issue: IssuesEntity) {
        const logged = await this.log.find({
            organizationId: issue.organizationId,
            subjectKey: `issue:${issue.uuid}`,
        });
        return mergeHistory(
            undefined,
            logged.map((r) => r.entry),
        );
    }

    async history(issue: IssuesEntity): Promise<EntryView[]> {
        return historyView(await this.historyOf(issue)).slice(0, 50);
    }

    async dismiss(
        issue: IssuesEntity,
        input: unknown,
        by: { userId?: string; email?: string } | undefined,
    ) {
        const parsed = z
            .object({
                category: z.enum(DECISION_CATEGORIES as [string, ...string[]]),
                reason: z.string().trim().min(10).max(300),
                reviewOn: z.string().max(10).optional(),
            })
            .safeParse(input);
        if (!parsed.success) {
            const field = parsed.error.issues[0]?.path[0];
            throw new BadRequestException(
                field === 'reason'
                    ? parsed.error.issues[0].code === 'too_big'
                        ? 'Keep the reason within 300 characters.'
                        : 'Say why in at least 10 characters.'
                    : 'Choose why this finding is dismissed.',
            );
        }
        const { category, reason } = parsed.data;
        const until = parsed.data.reviewOn
            ? reviewBy(parsed.data.reviewOn)
            : undefined;
        if (parsed.data.reviewOn && !until)
            throw new BadRequestException(
                'Choose a review date within the next year.',
            );
        const actor = actorOf(by) as Exclude<DecisionActor, 'system'>;
        const state = deriveState(await this.historyOf(issue));
        const dismissal: IIssueDismissal = {
            category: category as IIssueDismissal['category'],
            reason,
            ...(until ? { until: until.toISOString() } : {}),
            by: actor,
            at: new Date().toISOString(),
        };
        // The issue first: a failed write then leaves no history that says
        // more than the issue does. The entry is retried once.
        const updated = await this.issues.dismissScanIssue(
            issue.uuid,
            dismissal,
        );
        await this.write({
            ...this.subjectOf(issue),
            action: state.active ? 'renewed' : 'accepted',
            category: dismissal.category,
            reason,
            ...(until ? { until } : {}),
            ...(state.active && state.last?.until
                ? { previousUntil: state.last.until }
                : {}),
            by: actor,
        });
        return updated;
    }

    private async write(entry: Parameters<DecisionLog['insert']>[0]) {
        try {
            await this.log.insert(entry);
        } catch {
            await this.log.insert(entry);
        }
    }

    /** Back to open: a revoked entry, and the dismissal is cleared. */
    async reopen(
        issue: IssuesEntity,
        by: { userId?: string; email?: string } | undefined,
    ) {
        if (issue.status !== IssueStatus.DISMISSED) return issue;
        const state = deriveState(await this.historyOf(issue));
        const updated = await this.issues.reopenScanIssue(issue.uuid);
        if (state.last?.action !== 'revoked')
            await this.write({
                ...this.subjectOf(issue),
                action: 'revoked',
                reason: 'Reopened.',
                by: actorOf(by),
            });
        return updated;
    }
}
