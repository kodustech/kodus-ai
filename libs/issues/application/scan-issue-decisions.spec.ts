import { BadRequestException, NotFoundException } from '@nestjs/common';
import { IssueStatus } from '@libs/core/infrastructure/config/types/general/issues.type';
import { DecisionLog } from '@libs/security-scan/application/decision-log';
import { fakeConnection } from '@libs/security-scan/application/decision-log.fake';
import { IssueSource } from '../domain/interfaces/issues.interface';
import { ScanIssueDecisions } from './scan-issue-decisions';

const issue = {
    uuid: 'i1',
    organizationId: 'org',
    source: IssueSource.SECURITY_SCAN,
    status: IssueStatus.OPEN,
    repository: { id: 'r1', platform: 'github', host: 'github.com' },
};
const day = (n: number) =>
    new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
const who = { userId: 'u1', email: 'a@x.io' };

function build(found: object | null = issue) {
    const fake = fakeConnection();
    const issues = {
        findById: jest.fn().mockResolvedValue(found),
        dismissScanIssue: jest.fn(async (uuid, dismissal) => ({
            uuid,
            status: IssueStatus.DISMISSED,
            dismissal,
        })),
        reopenScanIssue: jest.fn(async (uuid) => ({ uuid })),
        agreeScanIssue: jest.fn(async (..._a: unknown[]) => undefined),
        withdrawScanIssueAgreement: jest.fn(
            async (..._a: unknown[]) => undefined,
        ),
    };
    const decisions = new ScanIssueDecisions(
        issues as never,
        new DecisionLog(fake.connection),
    );
    return { decisions, issues, fake };
}

describe('ScanIssueDecisions', () => {
    it('loads only a security-scan issue of the caller organization', async () => {
        const { decisions } = build();
        await expect(decisions.load('org', 'i1')).resolves.toMatchObject({
            uuid: 'i1',
        });
        await expect(decisions.load('other', 'i1')).rejects.toBeInstanceOf(
            NotFoundException,
        );
        const review = build({ ...issue, source: IssueSource.CODE_REVIEW });
        await expect(review.decisions.load('org', 'i1')).rejects.toBeInstanceOf(
            NotFoundException,
        );
    });

    it('needs a category, and an explanation of at least 10 characters for an accepted risk', async () => {
        const { decisions, issues, fake } = build();
        await expect(
            decisions.dismiss(
                issue as never,
                { reason: 'long enough reason' },
                who,
            ),
        ).rejects.toThrow('Choose why this finding is dismissed.');
        await expect(
            decisions.dismiss(
                issue as never,
                { category: 'nope', reason: 'long enough reason' },
                who,
            ),
        ).rejects.toThrow('Choose why this finding is dismissed.');
        await expect(
            decisions.dismiss(
                issue as never,
                { category: 'accepted-risk', reason: 'short' },
                who,
            ),
        ).rejects.toThrow(
            'Say why the risk is acceptable in at least 10 characters.',
        );
        await expect(
            decisions.dismiss(
                issue as never,
                {
                    category: 'false-positive',
                    reason: 'long enough reason',
                    reviewOn: day(500),
                },
                who,
            ),
        ).rejects.toThrow(BadRequestException);
        expect(issues.dismissScanIssue).not.toHaveBeenCalled();
        expect(fake.decisions()).toHaveLength(0);
    });

    it('dismisses: a log entry, status dismissed and the dismissal on the issue', async () => {
        const { decisions, issues, fake } = build();
        await decisions.dismiss(
            issue as never,
            {
                category: 'mitigated-elsewhere',
                reason: 'The gateway checks it',
                reviewOn: day(30),
            },
            who,
        );
        expect(fake.decisions()[0]).toMatchObject({
            subject: { kind: 'issue', key: 'i1' },
            seq: 1,
            action: 'accepted',
            category: 'mitigated-elsewhere',
            reason: 'The gateway checks it',
            by: who,
        });
        expect(fake.decisions()[0].until).toBeInstanceOf(Date);
        expect(issues.dismissScanIssue).toHaveBeenCalledTimes(1);
        const [uuid, stored] = issues.dismissScanIssue.mock
            .calls[0] as unknown as [string, any];
        expect(uuid).toBe('i1');
        expect(stored).toMatchObject({
            category: 'mitigated-elsewhere',
            reason: 'The gateway checks it',
            by: who,
        });
        expect(stored.until).toBe(fake.decisions()[0].until.toISOString());
    });

    it.each(['false-positive', 'mitigated-elsewhere', 'will-not-fix'])(
        'takes %s with no comment, and stores none',
        async (category) => {
            const { decisions, issues, fake } = build();
            await decisions.dismiss(issue as never, { category }, who);
            expect(fake.decisions()[0]).toMatchObject({ category });
            expect(fake.decisions()[0]).not.toHaveProperty('reason');
            const [, stored] = issues.dismissScanIssue.mock
                .calls[0] as unknown as [string, object];
            expect(stored).not.toHaveProperty('reason');
        },
    );

    it('records who agrees and takes it back, and neither closes the finding nor enters the log', async () => {
        const { decisions, issues, fake } = build();
        await expect(
            decisions.agree(issue as never, true, who),
        ).resolves.toEqual({ agreed: true });
        expect(issues.agreeScanIssue).toHaveBeenCalledWith(
            'i1',
            expect.objectContaining(who),
        );
        await expect(
            decisions.agree(issue as never, false, who),
        ).resolves.toEqual({ agreed: false });
        expect(issues.withdrawScanIssueAgreement).toHaveBeenCalledWith(
            'i1',
            'u1',
        );
        expect(issues.dismissScanIssue).not.toHaveBeenCalled();
        expect(fake.decisions()).toHaveLength(0);
    });

    it('takes no agreement on a closed finding, or from nobody', async () => {
        const { decisions, issues } = build();
        await expect(
            decisions.agree(
                { ...issue, status: IssueStatus.DISMISSED } as never,
                true,
                who,
            ),
        ).rejects.toBeInstanceOf(BadRequestException);
        await expect(
            decisions.agree(issue as never, true, undefined),
        ).rejects.toBeInstanceOf(BadRequestException);
        expect(issues.agreeScanIssue).not.toHaveBeenCalled();
    });

    it('takes the agreement back from who then says it is no problem, not from who accepts its risk', async () => {
        const { decisions, issues } = build();
        await decisions.dismiss(
            issue as never,
            { category: 'accepted-risk', reason: 'Internal tool only' },
            who,
        );
        expect(issues.withdrawScanIssueAgreement).not.toHaveBeenCalled();
        await decisions.dismiss(
            issue as never,
            { category: 'false-positive' },
            who,
        );
        expect(issues.withdrawScanIssueAgreement).toHaveBeenCalledWith(
            'i1',
            'u1',
        );
    });

    it('writes no history for a dismissal the issue did not take', async () => {
        const { decisions, issues, fake } = build();
        issues.dismissScanIssue.mockRejectedValueOnce(
            new Error('write failed'),
        );
        await expect(
            decisions.dismiss(
                issue as never,
                { category: 'accepted-risk', reason: 'Accepted for now' },
                who,
            ),
        ).rejects.toThrow('write failed');
        expect(fake.decisions()).toHaveLength(0);
    });

    it('reopens: a revoked entry, then open; a finding that is not dismissed is left alone', async () => {
        const { decisions, issues, fake } = build();
        await decisions.dismiss(
            issue as never,
            {
                category: 'false-positive',
                reason: 'Not reachable from outside',
            },
            who,
        );
        await decisions.reopen(
            { ...issue, status: IssueStatus.DISMISSED } as never,
            who,
        );
        expect(fake.decisions().map((d) => d.action)).toEqual([
            'accepted',
            'revoked',
        ]);
        expect(issues.reopenScanIssue).toHaveBeenCalledWith('i1');
        await decisions.reopen(issue as never, who);
        expect(fake.decisions()).toHaveLength(2);
        expect(
            (await decisions.history(issue as never)).map((e) => e.action),
        ).toEqual(['revoked', 'accepted']);
    });

    it('adds no revoked entry when another request reopened it first', async () => {
        const { decisions, issues, fake } = build();
        await decisions.dismiss(
            issue as never,
            {
                category: 'false-positive',
                reason: 'Not reachable from outside',
            },
            who,
        );
        // The other request reopened it first.
        issues.reopenScanIssue.mockResolvedValueOnce(null as never);
        await expect(
            decisions.reopen(
                { ...issue, status: IssueStatus.DISMISSED } as never,
                who,
            ),
        ).resolves.toMatchObject({ uuid: 'i1', status: IssueStatus.OPEN });
        expect(fake.decisions().map((d) => d.action)).toEqual(['accepted']);
    });
});
