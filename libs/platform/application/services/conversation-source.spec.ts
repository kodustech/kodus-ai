import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import { conversationSourceOf } from './conversation-source';

const repository = { id: '42', name: 'ledger', fullName: 'acme/ledger' };

describe('conversationSourceOf', () => {
    describe('GitHub', () => {
        it('reads a review comment: its link, the PR link and the commenter', () => {
            expect(
                conversationSourceOf(
                    {
                        platformType: PlatformType.GITHUB,
                        payload: {
                            comment: {
                                id: 99,
                                html_url:
                                    'https://github.com/acme/ledger/pull/7#discussion_r99',
                                user: { login: 'dev', id: 1 },
                            },
                            pull_request: {
                                number: 7,
                                html_url:
                                    'https://github.com/acme/ledger/pull/7',
                            },
                        },
                    },
                    { repository, pullRequestNumber: 7 },
                ),
            ).toEqual({
                platformType: PlatformType.GITHUB,
                repository: { id: '42', name: 'acme/ledger' },
                pullRequest: {
                    number: 7,
                    url: 'https://github.com/acme/ledger/pull/7',
                },
                comment: {
                    id: '99',
                    url: 'https://github.com/acme/ledger/pull/7#discussion_r99',
                },
                requestedBy: { login: 'dev', id: '1' },
            });
        });

        it('reads a PR conversation comment, whose PR comes as `issue`', () => {
            const source = conversationSourceOf(
                {
                    platformType: PlatformType.GITHUB,
                    payload: {
                        comment: {
                            id: 5,
                            html_url:
                                'https://github.com/acme/ledger/pull/7#issuecomment-5',
                            user: { login: 'dev', id: 1 },
                        },
                        issue: {
                            number: 7,
                            pull_request: {
                                url: 'https://api.github.com/repos/acme/ledger/pulls/7',
                                html_url:
                                    'https://github.com/acme/ledger/pull/7',
                            },
                        },
                    },
                },
                { repository, pullRequestNumber: 7 },
            );

            expect(source?.pullRequest.url).toBe(
                'https://github.com/acme/ledger/pull/7',
            );
            expect(source?.comment).toEqual({
                id: '5',
                url: 'https://github.com/acme/ledger/pull/7#issuecomment-5',
            });
        });
    });

    it('GitLab: the note link, the MR link and the username', () => {
        expect(
            conversationSourceOf(
                {
                    platformType: PlatformType.GITLAB,
                    payload: {
                        object_attributes: {
                            id: 301,
                            type: 'DiffNote',
                            url: 'https://gitlab.com/acme/ledger/-/merge_requests/7#note_301',
                        },
                        merge_request: {
                            iid: 7,
                            url: 'https://gitlab.com/acme/ledger/-/merge_requests/7',
                        },
                        user: { id: 3, username: 'dev', name: 'Dev Person' },
                    },
                },
                { repository, pullRequestNumber: 7 },
            ),
        ).toEqual({
            platformType: PlatformType.GITLAB,
            repository: { id: '42', name: 'acme/ledger' },
            pullRequest: {
                number: 7,
                url: 'https://gitlab.com/acme/ledger/-/merge_requests/7',
            },
            comment: {
                id: '301',
                url: 'https://gitlab.com/acme/ledger/-/merge_requests/7#note_301',
            },
            requestedBy: { login: 'dev', name: 'Dev Person', id: '3' },
        });
    });

    it('Bitbucket Cloud: the comment and PR html links, the nickname', () => {
        expect(
            conversationSourceOf(
                {
                    platformType: PlatformType.BITBUCKET,
                    payload: {
                        isDataCenterEvent: false,
                        comment: {
                            id: 88,
                            links: {
                                html: {
                                    href: 'https://bitbucket.org/acme/ledger/pull-requests/7#comment-88',
                                },
                            },
                            user: {
                                nickname: 'dev',
                                display_name: 'Dev Person',
                                uuid: '{0f0f}',
                            },
                        },
                        pullrequest: {
                            id: 7,
                            links: {
                                html: {
                                    href: 'https://bitbucket.org/acme/ledger/pull-requests/7',
                                },
                            },
                        },
                    },
                },
                { repository, pullRequestNumber: 7 },
            ),
        ).toEqual({
            platformType: PlatformType.BITBUCKET,
            repository: { id: '42', name: 'acme/ledger' },
            pullRequest: {
                number: 7,
                url: 'https://bitbucket.org/acme/ledger/pull-requests/7',
            },
            comment: {
                id: '88',
                url: 'https://bitbucket.org/acme/ledger/pull-requests/7#comment-88',
            },
            requestedBy: { login: 'dev', name: 'Dev Person', id: '0f0f' },
        });
    });

    it('Bitbucket Cloud: names a user with no nickname by display name, else account id', () => {
        const sourceFor = (user: Record<string, unknown>) =>
            conversationSourceOf(
                {
                    platformType: PlatformType.BITBUCKET,
                    payload: {
                        isDataCenterEvent: false,
                        comment: { id: 88, user },
                        pullrequest: { id: 7 },
                    },
                },
                { repository, pullRequestNumber: 7 },
            )?.requestedBy;

        expect(
            sourceFor({
                display_name: 'Dev Person',
                account_id: '5b10a2844c20165700ede21g',
                uuid: '{0f0f}',
            }),
        ).toEqual({ login: 'Dev Person', name: 'Dev Person', id: '0f0f' });
        expect(sourceFor({ account_id: '5b10a2844c20165700ede21g' })).toEqual({
            login: '5b10a2844c20165700ede21g',
            id: '5b10a2844c20165700ede21g',
        });
    });

    it('Bitbucket Data Center: builds the comment link from the PR link', () => {
        expect(
            conversationSourceOf(
                {
                    platformType: PlatformType.BITBUCKET,
                    payload: {
                        isDataCenterEvent: true,
                        comment: {
                            id: 12,
                            author: {
                                name: 'dev',
                                displayName: 'Dev Person',
                                id: 51,
                            },
                        },
                        pullrequest: {
                            id: 7,
                            links: {
                                self: [
                                    {
                                        href: 'https://bitbucket.acme.test/projects/ACME/repos/ledger/pull-requests/7',
                                    },
                                ],
                            },
                        },
                    },
                },
                { repository, pullRequestNumber: 7 },
            ),
        ).toEqual({
            platformType: PlatformType.BITBUCKET,
            repository: { id: '42', name: 'acme/ledger' },
            pullRequest: {
                number: 7,
                url: 'https://bitbucket.acme.test/projects/ACME/repos/ledger/pull-requests/7',
            },
            comment: {
                id: '12',
                url: 'https://bitbucket.acme.test/projects/ACME/repos/ledger/pull-requests/7/overview?commentId=12',
            },
            requestedBy: { login: 'dev', name: 'Dev Person', id: '51' },
        });
    });

    it('Azure Repos: builds the PR and thread links from the repository, without its userinfo', () => {
        expect(
            conversationSourceOf(
                {
                    platformType: PlatformType.AZURE_REPOS,
                    payload: {
                        resource: {
                            comment: {
                                id: 1,
                                author: {
                                    id: 'a-1',
                                    uniqueName: 'dev@acme.test',
                                    displayName: 'Dev Person',
                                },
                                _links: {
                                    threads: {
                                        href: 'https://dev.azure.com/acme/_apis/git/repositories/r/pullRequests/7/threads/314',
                                    },
                                },
                            },
                            pullRequest: {
                                pullRequestId: 7,
                                repository: {
                                    remoteUrl:
                                        'https://acme@dev.azure.com/acme/Ledger/_git/ledger',
                                },
                            },
                        },
                    },
                },
                { repository, pullRequestNumber: 7 },
            ),
        ).toEqual({
            platformType: PlatformType.AZURE_REPOS,
            repository: { id: '42', name: 'acme/ledger' },
            pullRequest: {
                number: 7,
                url: 'https://dev.azure.com/acme/Ledger/_git/ledger/pullrequest/7',
            },
            comment: {
                id: '1',
                url: 'https://dev.azure.com/acme/Ledger/_git/ledger/pullrequest/7?discussionId=314',
            },
            requestedBy: {
                login: 'dev@acme.test',
                name: 'Dev Person',
                id: 'a-1',
            },
        });
    });

    it('Forgejo: the comment link and the PR, sent as `issue` on a conversation comment', () => {
        expect(
            conversationSourceOf(
                {
                    platformType: PlatformType.FORGEJO,
                    payload: {
                        comment: {
                            id: 77,
                            html_url:
                                'https://code.acme.test/acme/ledger/pulls/7#issuecomment-77',
                            user: {
                                login: 'dev',
                                full_name: 'Dev Person',
                                id: 4,
                            },
                        },
                        issue: {
                            number: 7,
                            html_url:
                                'https://code.acme.test/acme/ledger/pulls/7',
                        },
                    },
                },
                { repository, pullRequestNumber: 7 },
            ),
        ).toEqual({
            platformType: PlatformType.FORGEJO,
            repository: { id: '42', name: 'acme/ledger' },
            pullRequest: {
                number: 7,
                url: 'https://code.acme.test/acme/ledger/pulls/7',
            },
            comment: {
                id: '77',
                url: 'https://code.acme.test/acme/ledger/pulls/7#issuecomment-77',
            },
            requestedBy: { login: 'dev', name: 'Dev Person', id: '4' },
        });
    });

    it('keeps the source without the links a payload lacks', () => {
        const source = conversationSourceOf(
            {
                platformType: PlatformType.GITHUB,
                payload: { comment: { id: 99, user: { login: 'dev', id: 1 } } },
            },
            { repository, pullRequestNumber: 7 },
        );

        expect(source).toEqual({
            platformType: PlatformType.GITHUB,
            repository: { id: '42', name: 'acme/ledger' },
            pullRequest: { number: 7 },
            comment: { id: '99' },
            requestedBy: { login: 'dev', id: '1' },
        });
        // Stored as is: an absent field is no key, not an undefined one.
        expect(Object.keys(source!.pullRequest)).toEqual(['number']);
        expect(Object.keys(source!.comment)).toEqual(['id']);
        expect(Object.keys(source!.requestedBy)).toEqual(['login', 'id']);
    });

    it('drops a link that is not http(s)', () => {
        const source = conversationSourceOf(
            {
                platformType: PlatformType.GITHUB,
                payload: {
                    comment: {
                        id: 99,
                        html_url: 'javascript:alert(1)',
                        user: { login: 'dev', id: 1 },
                    },
                },
            },
            { repository, pullRequestNumber: 7 },
        );

        expect(source?.comment).toEqual({ id: '99' });
    });

    it('names the repository owner/name when it has no full name', () => {
        const at = (repo: { id: number; name: string; owner?: string }) =>
            conversationSourceOf(
                {
                    platformType: PlatformType.GITHUB,
                    payload: { comment: { id: 99, user: { login: 'dev' } } },
                },
                { repository: repo, pullRequestNumber: 7 },
            )?.repository;

        expect(at({ id: 42, name: 'ledger', owner: 'acme' })).toEqual({
            id: '42',
            name: 'acme/ledger',
        });
        expect(at({ id: 42, name: 'acme/ledger', owner: 'acme' })).toEqual({
            id: '42',
            name: 'acme/ledger',
        });
        expect(at({ id: 42, name: 'ledger' })).toEqual({
            id: '42',
            name: 'ledger',
        });
    });

    it('is undefined without a requester, a comment id or a PR number', () => {
        const comment = { id: 99, user: { login: 'dev' } };
        expect(
            conversationSourceOf(
                {
                    platformType: PlatformType.GITHUB,
                    payload: { comment: { id: 99 } },
                },
                { repository, pullRequestNumber: 7 },
            ),
        ).toBeUndefined();
        expect(
            conversationSourceOf(
                {
                    platformType: PlatformType.GITHUB,
                    payload: { comment: { user: { login: 'dev' } } },
                },
                { repository, pullRequestNumber: 7 },
            ),
        ).toBeUndefined();
        expect(
            conversationSourceOf(
                { platformType: PlatformType.GITHUB, payload: { comment } },
                { repository, pullRequestNumber: 0 },
            ),
        ).toBeUndefined();
    });

    it('carries nothing from the payload but the fields it names', () => {
        const CANARY = 'canary-0f9e8d7c6b5a';
        const source = conversationSourceOf(
            {
                platformType: PlatformType.GITHUB,
                payload: {
                    action: 'created',
                    installation: { id: 1, access_tokens_url: CANARY },
                    comment: {
                        id: 99,
                        body: `@kody remember ${CANARY}`,
                        html_url:
                            'https://github.com/acme/ledger/pull/7#discussion_r99',
                        user: { login: 'dev', id: 1, email: CANARY },
                        diff_hunk: CANARY,
                    },
                    pull_request: {
                        number: 7,
                        html_url: 'https://github.com/acme/ledger/pull/7',
                        body: CANARY,
                        head: { ref: CANARY },
                    },
                    sender: { login: CANARY },
                },
            },
            { repository, pullRequestNumber: 7 },
        );

        expect(source).toEqual({
            platformType: PlatformType.GITHUB,
            repository: { id: '42', name: 'acme/ledger' },
            pullRequest: {
                number: 7,
                url: 'https://github.com/acme/ledger/pull/7',
            },
            comment: {
                id: '99',
                url: 'https://github.com/acme/ledger/pull/7#discussion_r99',
            },
            requestedBy: { login: 'dev', id: '1' },
        });
        expect(JSON.stringify(source)).not.toContain(CANARY);
    });

    it('is undefined on a platform that is not a code host, and never throws', () => {
        expect(
            conversationSourceOf(
                { platformType: PlatformType.SLACK, payload: {} },
                { repository, pullRequestNumber: 7 },
            ),
        ).toBeUndefined();
        expect(
            conversationSourceOf(
                { platformType: PlatformType.GITHUB, payload: undefined },
                { repository, pullRequestNumber: 7 },
            ),
        ).toBeUndefined();
    });
});
