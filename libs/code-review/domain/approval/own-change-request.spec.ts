import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import {
    createDismissalJudge,
    findingDismissalListOf,
} from '../dismissal/finding-dismissal';
import {
    hasOpenChangeRequestFinding,
    hasOpenFinding,
    hostCommentKey,
    isCriticalFinding,
    unlistedResolutions,
} from './own-change-request';

const thread = (id: number | string, isResolved: boolean) => ({
    id,
    isResolved,
});

const open = (
    commentIds: string[],
    comments: Parameters<typeof hasOpenFinding>[1],
    platform = PlatformType.GITLAB,
) => hasOpenFinding(commentIds, comments, platform);

describe('hasOpenFinding', () => {
    it('is closed once every finding behind the request is resolved, whatever else is open', () => {
        expect(
            open(
                ['1', '2'],
                [thread(1, true), thread(2, true), thread(3, false)],
            ),
        ).toBe(false);
    });

    it('stays open while one of them is unresolved', () => {
        expect(open(['1', '2'], [thread(1, true), thread(2, false)])).toBe(
            true,
        );
    });

    it('counts a comment the host does not list as open', () => {
        expect(open(['1'], [])).toBe(true);
        expect(open(['1'], [thread(2, true)])).toBe(true);
    });

    it('stays open with no finding on record to check', () => {
        expect(open([], [thread(1, true)])).toBe(true);
    });

    it('reads a comment listed twice by its first entry, and skips one without an id', () => {
        expect(open(['1'], [thread(1, true), thread(1, false)])).toBe(false);
        expect(open(['1'], [thread(1, false), thread(1, true)])).toBe(true);
        expect(open(['1'], [{ isResolved: false }, thread(1, true)])).toBe(
            false,
        );
    });

    it('treats a thread without a resolved flag as open', () => {
        expect(open(['1'], [{ id: 1 }])).toBe(true);
    });

    it('resolves a GitHub thread by the database id of its comment', () => {
        expect(
            open(
                ['11'],
                [{ id: 'PRRT_x', fullDatabaseId: 11, isResolved: true }],
                PlatformType.GITHUB,
            ),
        ).toBe(false);
    });
});

describe('hostCommentKey', () => {
    it.each([
        [PlatformType.GITHUB, { id: 'node', fullDatabaseId: 11 }, '11'],
        [PlatformType.GITHUB, { id: 12 }, '12'],
        [PlatformType.AZURE_REPOS, { id: 1, threadId: 13 }, '13'],
        [PlatformType.AZURE_REPOS, { id: 1 }, undefined],
        [PlatformType.BITBUCKET, { id: 14, threadId: 99 }, '14'],
        [PlatformType.FORGEJO, { id: '' }, undefined],
        [PlatformType.GITLAB, { id: null }, undefined],
        [PlatformType.GITLAB, { id: 0 }, '0'],
    ])('reads the id each host matches on (%s)', (platform, comment, key) => {
        expect(hostCommentKey(comment, platform)).toBe(key);
    });
});

describe('isCriticalFinding', () => {
    it.each([
        ['critical', true],
        ['CRITICAL', true],
        ['high', false],
        [undefined, false],
    ])('%s -> %s', (severity, expected) => {
        expect(isCriticalFinding({ severity })).toBe(expected);
    });
});

describe('hasOpenChangeRequestFinding', () => {
    const github = PlatformType.GITHUB;
    const hostThread = (fullDatabaseId: number, isResolved: boolean) => ({
        fullDatabaseId,
        isResolved,
    });

    it('closes a finding the implementation check found implemented, with no comment id', () => {
        expect(
            hasOpenChangeRequestFinding(
                { commentIds: [], suggestionIds: ['a'] },
                [{ suggestionId: 'a', implementationStatus: 'implemented' }],
                [],
                github,
            ),
        ).toBe(false);
    });

    it('closes a finding whose thread is resolved on the host, though not implemented', () => {
        expect(
            hasOpenChangeRequestFinding(
                { commentIds: ['11'], suggestionIds: ['a'] },
                [
                    {
                        suggestionId: 'a',
                        commentId: '11',
                        implementationStatus: 'not_implemented',
                    },
                ],
                [hostThread(11, true)],
                github,
            ),
        ).toBe(false);
    });

    // Only A had a comment id; A is fixed, B is not. Judged by comments
    // alone the request would leave with B still open.
    it('keeps a finding open when it has no comment id and is not implemented', () => {
        expect(
            hasOpenChangeRequestFinding(
                { commentIds: ['11'], suggestionIds: ['a', 'b'] },
                [
                    {
                        suggestionId: 'a',
                        commentId: '11',
                        implementationStatus: 'implemented',
                    },
                    {
                        suggestionId: 'b',
                        implementationStatus: 'not_implemented',
                    },
                ],
                [hostThread(11, true)],
                github,
            ),
        ).toBe(true);
    });

    it('keeps a partially implemented finding open', () => {
        expect(
            hasOpenChangeRequestFinding(
                { commentIds: [], suggestionIds: ['a'] },
                [
                    {
                        suggestionId: 'a',
                        implementationStatus: 'partially_implemented',
                    },
                ],
                [],
                github,
            ),
        ).toBe(true);
    });

    // The suggestions were never saved (the save timed out or failed), so
    // only the thread each finding was posted as can tell.
    it('judges a suggestion the PR never stored by the thread it was posted as', () => {
        const request = {
            commentIds: ['11'],
            suggestionIds: ['a'],
            findingComments: [{ suggestionId: 'a', commentId: '11' }],
        };
        expect(
            hasOpenChangeRequestFinding(
                request,
                [],
                [hostThread(11, true)],
                github,
            ),
        ).toBe(false);
        expect(
            hasOpenChangeRequestFinding(
                request,
                [],
                [hostThread(11, false)],
                github,
            ),
        ).toBe(true);
    });

    it('keeps a stored finding with no comment id open by the thread it was posted as', () => {
        expect(
            hasOpenChangeRequestFinding(
                {
                    commentIds: ['11'],
                    suggestionIds: ['a'],
                    findingComments: [{ suggestionId: 'a', commentId: '11' }],
                },
                [
                    {
                        suggestionId: 'a',
                        implementationStatus: 'not_implemented',
                    },
                ],
                [hostThread(11, true)],
                github,
            ),
        ).toBe(false);
    });

    it('keeps a suggestion the PR no longer stores open', () => {
        expect(
            hasOpenChangeRequestFinding(
                { commentIds: [], suggestionIds: ['a'] },
                [],
                [],
                github,
            ),
        ).toBe(true);
    });

    // A request recorded by comment alone, merged with a later one that
    // carried suggestion ids.
    it('keeps a finding recorded by its comment alone open while its thread is', () => {
        const request = { commentIds: ['11', '22'], suggestionIds: ['a'] };
        const stored = [
            {
                suggestionId: 'a',
                commentId: '11',
                implementationStatus: 'implemented',
            },
        ];
        expect(
            hasOpenChangeRequestFinding(
                request,
                stored,
                [hostThread(11, true), hostThread(22, false)],
                github,
            ),
        ).toBe(true);
        expect(
            hasOpenChangeRequestFinding(
                request,
                stored,
                [hostThread(11, false), hostThread(22, true)],
                github,
            ),
        ).toBe(false);
    });

    it('skips an empty comment id, which no thread could ever match', () => {
        expect(
            hasOpenChangeRequestFinding(
                { commentIds: [''], suggestionIds: ['a'] },
                [{ suggestionId: 'a', implementationStatus: 'implemented' }],
                [],
                github,
            ),
        ).toBe(false);
    });

    it('judges a request recorded before its suggestions by its comments', () => {
        expect(
            hasOpenChangeRequestFinding(
                { commentIds: ['11'] },
                [],
                [hostThread(11, true)],
                github,
            ),
        ).toBe(false);
        expect(
            hasOpenChangeRequestFinding({ commentIds: [] }, [], [], github),
        ).toBe(true);
    });
});

describe('unlistedResolutions', () => {
    const judge = (users: string[], teams: string[] = []) =>
        createDismissalJudge(
            findingDismissalListOf({ findingDismissal: { users, teams } })!,
            jest.fn().mockResolvedValue('not-member'),
        );

    it('counts a thread resolved by someone on the list', async () => {
        const unlisted = await unlistedResolutions(
            ['1'],
            [{ id: 1, isResolved: true, resolvedBy: { id: '42' } }],
            PlatformType.GITLAB,
            judge(['42']),
        );
        expect([...unlisted]).toEqual([]);
    });

    it('does not count a thread resolved by someone off the list', async () => {
        const unlisted = await unlistedResolutions(
            ['1'],
            [{ id: 1, isResolved: true, resolvedBy: { id: '7' } }],
            PlatformType.GITLAB,
            judge(['42']),
        );
        expect([...unlisted]).toEqual(['1']);
    });

    it('does not count a resolution whose resolver the host did not name', async () => {
        const unlisted = await unlistedResolutions(
            ['1'],
            [{ id: 1, isResolved: true }],
            PlatformType.GITHUB,
            judge(['42']),
        );
        expect([...unlisted]).toEqual(['1']);
    });

    it('on a host that names no resolver, counts it once someone on the list replied in the thread', async () => {
        const replied = await unlistedResolutions(
            ['5'],
            [
                {
                    id: 9,
                    threadId: 5,
                    isResolved: true,
                    replyAuthors: [{ id: 'author' }, { id: 'lead' }],
                },
            ],
            PlatformType.AZURE_REPOS,
            judge(['lead']),
        );
        const silent = await unlistedResolutions(
            ['5'],
            [
                {
                    id: 9,
                    threadId: 5,
                    isResolved: true,
                    replyAuthors: [{ id: 'author' }],
                },
            ],
            PlatformType.AZURE_REPOS,
            judge(['lead']),
        );
        expect([...replied]).toEqual([]);
        expect([...silent]).toEqual(['5']);
    });

    it('judges only resolved threads among the findings asked about', async () => {
        const membership = jest.fn().mockResolvedValue('member');
        const unlisted = await unlistedResolutions(
            ['1', '2'],
            [
                {
                    id: 1,
                    isResolved: false,
                    resolvedBy: { id: 'x', handle: 'x' },
                },
                {
                    id: 2,
                    isResolved: true,
                    resolvedBy: { id: 'y', handle: 'y' },
                },
                {
                    id: 3,
                    isResolved: true,
                    resolvedBy: { id: 'z', handle: 'z' },
                },
            ],
            PlatformType.GITLAB,
            createDismissalJudge(
                findingDismissalListOf({
                    findingDismissal: { teams: ['leads'] },
                })!,
                membership,
            ),
        );
        expect([...unlisted]).toEqual([]);
        expect(membership).toHaveBeenCalledTimes(1);
        expect(membership).toHaveBeenCalledWith('leads', 'y');
    });

    it('judges every resolved thread when no finding is named', async () => {
        const unlisted = await unlistedResolutions(
            undefined,
            [
                { id: 1, isResolved: true, resolvedBy: { id: '7' } },
                { id: 2, isResolved: true, resolvedBy: { id: '42' } },
            ],
            PlatformType.GITLAB,
            judge(['42']),
        );
        expect([...unlisted]).toEqual(['1']);
    });
});

describe('hasOpenFinding with resolutions that do not count', () => {
    it('keeps a finding open when its resolution does not count', () => {
        expect(
            hasOpenFinding(
                ['1'],
                [thread(1, true)],
                PlatformType.GITLAB,
                new Set(['1']),
            ),
        ).toBe(true);
        expect(
            hasOpenFinding(
                ['1'],
                [thread(1, true)],
                PlatformType.GITLAB,
                new Set(),
            ),
        ).toBe(false);
    });

    it('keeps a change-request finding open on an uncounted resolution, unless implemented', () => {
        const request = { suggestionIds: ['s1', 's2'] };
        const stored = [
            { suggestionId: 's1', commentId: '1' },
            {
                suggestionId: 's2',
                commentId: '2',
                implementationStatus: 'implemented',
            },
        ];
        const comments = [thread(1, true), thread(2, true)];
        expect(
            hasOpenChangeRequestFinding(
                request,
                stored,
                comments,
                PlatformType.GITLAB,
                new Set(['1']),
            ),
        ).toBe(true);
        expect(
            hasOpenChangeRequestFinding(
                request,
                stored,
                comments,
                PlatformType.GITLAB,
                new Set(['2']),
            ),
        ).toBe(false);
    });
});
