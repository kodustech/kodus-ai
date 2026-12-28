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

/** The shortest explanation of an accepted risk. */
const MIN_ACCEPT_REASON = 10;

/** These say the finding is no problem; the others, that it is one the team lives with. */
const SCAN_WAS_WRONG = new Set<IIssueDismissal['category']>([
    'false-positive',
    'mitigated-elsewhere',
]);

/**
 * A person's decision about a code finding of a deep scan: dismissed with a
 * category, a comment (required for an accepted risk), and optionally a date after which it comes back, or
 * reopened. Each is an entry of the decision log; a thumbs up decides nothing,
 * so it is kept on the issue only. The issue keeps the last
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
                reason: z.string().trim().max(300).default(''),
                reviewOn: z.string().max(10).optional(),
            })
            // A risk nobody explained is a risk nobody can review.
            .refine(
                (d) =>
                    d.category !== 'accepted-risk' ||
                    d.reason.length >= MIN_ACCEPT_REASON,
                { path: ['reason'] },
            )
            .safeParse(input);
        if (!parsed.success) {
            const field = parsed.error.issues[0]?.path[0];
            throw new BadRequestException(
                field === 'reason'
                    ? parsed.error.issues[0].code === 'too_big'
                        ? 'Keep the reason within 300 characters.'
                        : `Say why the risk is acceptable in at least ${MIN_ACCEPT_REASON} characters.`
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
            ...(reason && { reason }),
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
            ...(reason && { reason }),
            ...(until ? { until } : {}),
            ...(state.active && state.last?.until
                ? { previousUntil: state.last.until }
                : {}),
            by: actor,
        });
        // Not a real problem after all: that person no longer agrees with it.
        if (SCAN_WAS_WRONG.has(dismissal.category) && actor.userId)
            await this.issues.withdrawScanIssueAgreement(
                issue.uuid,
                actor.userId,
            );
        return updated;
    }

    /** A thumbs up, or taking it back. The finding stays open either way. */
    async agree(
        issue: IssuesEntity,
        on: boolean,
        by: { userId?: string; email?: string } | undefined,
    ): Promise<{ agreed: boolean }> {
        if (!by?.userId) throw new BadRequestException('Sign in to do this.');
        if (!on) {
            await this.issues.withdrawScanIssueAgreement(issue.uuid, by.userId);
            return { agreed: false };
        }
        if (issue.status !== IssueStatus.OPEN)
            throw new BadRequestException('This issue is no longer open.');
        await this.issues.agreeScanIssue(issue.uuid, {
            userId: by.userId,
            ...(by.email ? { email: by.email } : {}),
            at: new Date().toISOString(),
        });
        return { agreed: true };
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
        // Another request reopened it first, and wrote the entry.
        if (!updated) return this.issues.findById(issue.uuid);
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
