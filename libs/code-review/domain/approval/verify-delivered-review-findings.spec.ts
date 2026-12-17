import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';
import { ImplementationStatus } from '@libs/platformData/domain/pullRequests/enums/implementationStatus.enum';
import {
    createDismissalJudge,
    findingDismissalListOf,
} from '../dismissal/finding-dismissal';
import {
    REVIEW_FINDINGS_RESOLVED_BY_UNLISTED,
    REVIEW_FINDINGS_UNVERIFIED,
    deliveredReviewFindingsHoldReason,
} from './verify-delivered-review-findings';

const UNRESOLVED = 'Review findings remain unresolved.';

describe('deliveredReviewFindingsHoldReason', () => {
    const hold = (
        suggestions: Array<{
            comment?: { id?: string | number | null } | null;
            implementationStatus?: unknown;
        }>,
        comments: Array<{ id: string; isResolved: boolean }> | null,
        recorded: {
            lineFindings: number;
            lineCommentIds?: (string | null)[];
        } = { lineFindings: 0, lineCommentIds: [] },
    ) => {
        const load = jest.fn().mockResolvedValue(comments);
        return {
            load,
            reason: deliveredReviewFindingsHoldReason(
                suggestions,
                recorded,
                PlatformType.GITLAB,
                load,
            ),
        };
    };

    it('holds while a delivered finding from any run is open', async () => {
        const { reason } = hold(
            [{ comment: { id: 'a' } }, { comment: { id: 'b' } }],
            [
                { id: 'a', isResolved: true },
                { id: 'b', isResolved: false },
            ],
        );
        await expect(reason).resolves.toBe(UNRESOLVED);
    });

    it('does not hold once every delivered finding is resolved', async () => {
        const { reason } = hold(
            [{ comment: { id: 'a' } }],
            [{ id: 'a', isResolved: true }],
        );
        await expect(reason).resolves.toBeUndefined();
    });

    it('counts a finding the implementation check marked implemented as closed, thread open or not', async () => {
        const { reason } = hold(
            [
                {
                    comment: { id: 'a' },
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                },
                { comment: { id: 'b' } },
            ],
            [
                { id: 'a', isResolved: false },
                { id: 'b', isResolved: true },
            ],
        );
        await expect(reason).resolves.toBeUndefined();
    });

    it('reads a legacy spelling of implemented as implemented', async () => {
        const { reason } = hold(
            [{ comment: { id: 'a' }, implementationStatus: ' Implemented ' }],
            [{ id: 'a', isResolved: false }],
        );
        await expect(reason).resolves.toBeUndefined();
    });

    it('keeps a partially implemented finding open', async () => {
        const { reason } = hold(
            [
                {
                    comment: { id: 'a' },
                    implementationStatus:
                        ImplementationStatus.PARTIALLY_IMPLEMENTED,
                },
            ],
            [{ id: 'a', isResolved: false }],
        );
        await expect(reason).resolves.toBe(UNRESOLVED);
    });

    it('does not read the host when every delivered finding is implemented', async () => {
        const { reason, load } = hold(
            [
                {
                    comment: { id: 'a' },
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                },
            ],
            null,
        );
        await expect(reason).resolves.toBeUndefined();
        expect(load).not.toHaveBeenCalled();
    });

    it('still checks this run against every delivered finding, implemented ones included', async () => {
        const { reason } = hold(
            [
                {
                    comment: { id: 'a' },
                    implementationStatus: ImplementationStatus.IMPLEMENTED,
                },
            ],
            [],
            { lineFindings: 1, lineCommentIds: ['missing'] },
        );
        await expect(reason).resolves.toBe(REVIEW_FINDINGS_UNVERIFIED);
    });

    it('cannot verify an implemented finding stored without a comment id', async () => {
        const { reason } = hold(
            [{ implementationStatus: ImplementationStatus.IMPLEMENTED }],
            [],
        );
        await expect(reason).resolves.toBe(REVIEW_FINDINGS_UNVERIFIED);
    });

    it('cannot verify findings when the host read fails', async () => {
        const { reason } = hold([{ comment: { id: 'a' } }], null);
        await expect(reason).resolves.toBe(REVIEW_FINDINGS_UNVERIFIED);
    });

    it('holds a finding the host no longer lists', async () => {
        const { reason } = hold([{ comment: { id: 'a' } }], []);
        await expect(reason).resolves.toBe(UNRESOLVED);
    });

    describe('with a list of who may dismiss findings', () => {
        const judge = createDismissalJudge(
            findingDismissalListOf({ findingDismissal: { users: ['42'] } })!,
            jest.fn(),
        );
        const withList = (
            suggestions: Array<{
                comment?: { id?: string } | null;
                implementationStatus?: unknown;
            }>,
            comments: Array<{
                id: string;
                isResolved: boolean;
                resolvedBy?: { id: string };
            }>,
            onUnlisted?: (ids: string[]) => void,
        ) =>
            deliveredReviewFindingsHoldReason(
                suggestions,
                { lineFindings: 0, lineCommentIds: [] },
                PlatformType.GITLAB,
                jest.fn().mockResolvedValue(comments),
                { dismissal: judge, onUnlistedResolutions: onUnlisted },
            );

        it('holds when a finding was resolved by someone off the list, and names it', async () => {
            const onUnlisted = jest.fn();
            await expect(
                withList(
                    [{ comment: { id: 'a' } }, { comment: { id: 'b' } }],
                    [
                        { id: 'a', isResolved: true, resolvedBy: { id: '42' } },
                        { id: 'b', isResolved: true, resolvedBy: { id: '7' } },
                    ],
                    onUnlisted,
                ),
            ).resolves.toBe(REVIEW_FINDINGS_RESOLVED_BY_UNLISTED);
            expect(onUnlisted).toHaveBeenCalledWith(['b']);
        });

        it('approves once someone on the list resolved every finding', async () => {
            await expect(
                withList(
                    [{ comment: { id: 'a' } }],
                    [{ id: 'a', isResolved: true, resolvedBy: { id: '42' } }],
                ),
            ).resolves.toBeUndefined();
        });

        it('reports an open finding before an uncounted resolution', async () => {
            await expect(
                withList(
                    [{ comment: { id: 'a' } }, { comment: { id: 'b' } }],
                    [
                        { id: 'a', isResolved: false },
                        { id: 'b', isResolved: true, resolvedBy: { id: '7' } },
                    ],
                ),
            ).resolves.toBe(UNRESOLVED);
        });

        it('still closes an implemented finding whoever resolved its thread', async () => {
            await expect(
                withList(
                    [
                        {
                            comment: { id: 'a' },
                            implementationStatus:
                                ImplementationStatus.IMPLEMENTED,
                        },
                    ],
                    [{ id: 'a', isResolved: true, resolvedBy: { id: '7' } }],
                ),
            ).resolves.toBeUndefined();
        });
    });
});
