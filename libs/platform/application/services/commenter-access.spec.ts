import { PlatformType } from '@libs/core/domain/enums/platform-type.enum';

import {
    commenterOf,
    eventSenderOf,
    reviewCommandAccess,
    threadPersonOf,
} from './commenter-access';

const org = { organizationId: 'org-1', teamId: 'team-1' };

const github = (association: string, login = 'dev') => ({
    platformType: PlatformType.GITHUB,
    payload: {
        sender: { login, id: 1 },
        comment: {
            id: 77,
            body: '@kody review -m ultra',
            author_association: association,
        },
        issue: { number: 5 },
        repository: { id: 9, name: 'ledger', owner: { login: 'acme' } },
    },
});

const service = (
    canWrite?: boolean | Error,
    members: unknown[] = [],
    stored:
        | {
              login: string;
              authorId?: string;
              body: string;
              pullRequestNumber?: number;
          }
        | null
        | undefined = {
        login: 'dev',
        body: '@kody review -m ultra',
        pullRequestNumber: 5,
    },
) => ({
    userCanWrite: jest.fn(async () => {
        if (canWrite instanceof Error) throw canWrite;
        return canWrite;
    }),
    getListMembers: jest.fn(async () => members),
    readComment: jest.fn(async () => stored),
});

/** The command as the provider stores it, by this author. */
const storedBy = (login: string, authorId?: string) => ({
    login,
    authorId,
    body: '@kody review -m ultra',
    pullRequestNumber: 5,
});

describe('reviewCommandAccess', () => {
    // Who wrote a comment is the delivery's word: a delivery that names a
    // maintainer counts only when GitHub stores that comment as theirs.
    describe('a GitHub comment counts only as GitHub stores it', () => {
        it.each([
            ['no such comment', null],
            [
                'another author',
                {
                    login: 'outsider',
                    body: '@kody review -m ultra',
                    pullRequestNumber: 5,
                },
            ],
            [
                'other text',
                { login: 'dev', body: 'thanks!', pullRequestNumber: 5 },
            ],
            [
                'another pull request',
                {
                    login: 'dev',
                    body: '@kody review -m ultra',
                    pullRequestNumber: 6,
                },
            ],
        ])('is none when GitHub has %s', async (_label, stored) => {
            const codeManagement = service(true, [], stored as any);
            await expect(
                reviewCommandAccess(
                    codeManagement as any,
                    github('OWNER'),
                    org,
                    'ultra',
                ),
            ).resolves.toBe('none');
            // The permission is asked first: the comment is read back only
            // for someone who can write.
            expect(codeManagement.userCanWrite).toHaveBeenCalled();
        });

        it('is unknown when GitHub cannot say', async () => {
            const codeManagement = service(true);
            codeManagement.readComment.mockResolvedValue(undefined);
            await expect(
                reviewCommandAccess(
                    codeManagement as any,
                    github('OWNER'),
                    org,
                    'ultra',
                ),
            ).resolves.toBe('unknown');
        });

        it('asks for the permission of the stored comment', async () => {
            const codeManagement = service(true);
            await expect(
                reviewCommandAccess(
                    codeManagement as any,
                    github('OWNER'),
                    org,
                    'ultra',
                ),
            ).resolves.toBe('write');
            expect(codeManagement.readComment).toHaveBeenCalledWith(
                expect.objectContaining({ commentId: 77, onDiff: false }),
                PlatformType.GITHUB,
            );
        });
    });

    it('asks nothing for a command that is not Heavy or Ultra', async () => {
        const codeManagement = service(true);
        for (const mode of [undefined, 'balanced']) {
            await expect(
                reviewCommandAccess(
                    codeManagement as any,
                    github('OWNER'),
                    org,
                    mode,
                ),
            ).resolves.toBeUndefined();
        }
        expect(codeManagement.userCanWrite).not.toHaveBeenCalled();
    });

    it('a stranger or contributor on GitHub has none, without asking the host', async () => {
        const codeManagement = service(true);
        for (const association of ['NONE', 'CONTRIBUTOR', 'FIRST_TIMER']) {
            await expect(
                reviewCommandAccess(
                    codeManagement as any,
                    github(association),
                    org,
                    'ultra',
                ),
            ).resolves.toBe('none');
        }
        expect(codeManagement.userCanWrite).not.toHaveBeenCalled();
    });

    it('a collaborator is asked for: write or none, as the host says', async () => {
        await expect(
            reviewCommandAccess(
                service(true) as any,
                github('COLLABORATOR'),
                org,
                'heavy',
            ),
        ).resolves.toBe('write');
        await expect(
            reviewCommandAccess(
                service(false) as any,
                github('MEMBER'),
                org,
                'heavy',
            ),
        ).resolves.toBe('none');
    });

    it('is unknown when the host fails or cannot say', async () => {
        await expect(
            reviewCommandAccess(
                service(new Error('502')) as any,
                github('OWNER'),
                org,
                'ultra',
            ),
        ).resolves.toBe('unknown');
        await expect(
            reviewCommandAccess(
                service(undefined) as any,
                github('OWNER'),
                org,
                'ultra',
            ),
        ).resolves.toBe('unknown');
    });

    it('is unknown without an organization to ask with', async () => {
        const codeManagement = service(true);
        await expect(
            reviewCommandAccess(
                codeManagement as any,
                github('OWNER'),
                undefined,
                'ultra',
            ),
        ).resolves.toBe('unknown');
        expect(codeManagement.userCanWrite).not.toHaveBeenCalled();
    });

    it("reads the workspace's members on Bitbucket", async () => {
        const bitbucket = {
            platformType: PlatformType.BITBUCKET,
            payload: {
                actor: { uuid: '{abc}', display_name: 'Dev' },
                comment: { id: 11, content: { raw: '@kody review -m ultra' } },
                pullrequest: { id: 5 },
            },
        };
        await expect(
            reviewCommandAccess(
                service(undefined, [{ id: '{abc}' }], storedBy('dev', '{abc}')) as any,
                bitbucket,
                org,
                'ultra',
            ),
        ).resolves.toBe('write');
        await expect(
            reviewCommandAccess(
                service(undefined, [{ id: '{zzz}' }]) as any,
                bitbucket,
                org,
                'ultra',
            ),
        ).resolves.toBe('none');
    });

    it("does not take a Bitbucket member's display name for their id", async () => {
        const impostor = {
            platformType: PlatformType.BITBUCKET,
            payload: { actor: { uuid: '{zzz}', display_name: 'Maintainer' } },
        };
        await expect(
            reviewCommandAccess(
                service(undefined, [
                    { id: '{abc}', name: 'Maintainer' },
                ]) as any,
                impostor,
                org,
                'ultra',
            ),
        ).resolves.toBe('none');
    });

    it('asks Bitbucket Data Center for the effective permission, by username', async () => {
        const dataCenter = {
            platformType: PlatformType.BITBUCKET,
            payload: {
                isDataCenterEvent: true,
                actor: { name: 'dev', id: 7, displayName: 'Dev' },
                comment: { id: 11, text: '@kody review -m ultra' },
                pullrequest: { id: 5, toRef: { repository: { id: 42 } } },
            },
        };
        for (const [canWrite, access] of [
            [true, 'write'],
            [false, 'none'],
            [undefined, 'unknown'],
        ] as const) {
            const codeManagement = service(
                canWrite,
                [{ id: 'dev' }],
                storedBy('Dev', '7'),
            );
            await expect(
                reviewCommandAccess(
                    codeManagement as any,
                    dataCenter,
                    org,
                    'ultra',
                ),
            ).resolves.toBe(access);
            expect(codeManagement.userCanWrite).toHaveBeenCalledWith(
                expect.objectContaining({
                    login: 'dev',
                    repository: { id: '42' },
                }),
                PlatformType.BITBUCKET,
            );
            expect(codeManagement.getListMembers).not.toHaveBeenCalled();
        }
    });

    it("asks Forgejo for the commenter's permission on the repository", async () => {
        const codeManagement = service(false, [{ id: 3, name: 'dev' }]);
        await expect(
            reviewCommandAccess(
                codeManagement as any,
                {
                    platformType: PlatformType.FORGEJO,
                    payload: {
                        comment: { user: { login: 'dev', id: 3 } },
                        repository: { id: 9, full_name: 'acme/ledger' },
                    },
                },
                org,
                'heavy',
            ),
        ).resolves.toBe('none');
        expect(codeManagement.userCanWrite).toHaveBeenCalledWith(
            expect.objectContaining({
                login: 'dev',
                repository: { id: '9', name: 'acme/ledger' },
            }),
            PlatformType.FORGEJO,
        );
        expect(codeManagement.getListMembers).not.toHaveBeenCalled();
    });

    it("reads the organization's members on Azure Repos", async () => {
        const azure = (displayName: string) => ({
            platformType: PlatformType.AZURE_REPOS,
            payload: {
                resource: {
                    comment: {
                        id: 3,
                        content: '@kody review -m ultra',
                        author: { id: 'guid-1', displayName },
                        _links: { threads: { href: 'https://x/threads/12' } },
                    },
                    pullRequest: {
                        pullRequestId: 5,
                        repository: { id: 'r1', name: 'ledger' },
                    },
                },
            },
        });
        const members = [{ id: 'aad.descriptor', name: 'Dev' }];
        await expect(
            reviewCommandAccess(
                service(undefined, members, storedBy('dev@x', 'GUID-1')) as any,
                azure('Dev'),
                org,
                'heavy',
            ),
        ).resolves.toBe('write');
        await expect(
            reviewCommandAccess(
                service(undefined, members) as any,
                azure('Someone'),
                org,
                'heavy',
            ),
        ).resolves.toBe('none');
    });

    it('a Bitbucket actor known only by account_id is unknown, not a non-member', async () => {
        await expect(
            reviewCommandAccess(
                service(undefined, [{ id: 'abc', name: 'Dev' }]) as any,
                {
                    platformType: PlatformType.BITBUCKET,
                    payload: {
                        actor: { account_id: '557058:x', display_name: 'Dev' },
                    },
                },
                org,
                'ultra',
            ),
        ).resolves.toBe('unknown');
    });

    it('is unknown when the member list comes back empty or names no commenter', async () => {
        const bitbucket = {
            platformType: PlatformType.BITBUCKET,
            payload: { actor: { uuid: '{abc}' } },
        };
        await expect(
            reviewCommandAccess(
                service(undefined, []) as any,
                bitbucket,
                org,
                'ultra',
            ),
        ).resolves.toBe('unknown');
        const codeManagement = service(undefined, [{ id: '{abc}' }]);
        await expect(
            reviewCommandAccess(
                codeManagement as any,
                {
                    platformType: PlatformType.BITBUCKET,
                    payload: { actor: {} },
                },
                org,
                'ultra',
            ),
        ).resolves.toBe('unknown');
        expect(codeManagement.getListMembers).not.toHaveBeenCalled();
    });

    it('asks Bitbucket Cloud for a complete member list', async () => {
        const codeManagement = service(undefined, [{ id: '{abc}' }]);
        await reviewCommandAccess(
            codeManagement as any,
            {
                platformType: PlatformType.BITBUCKET,
                payload: { actor: { uuid: '{abc}' } },
            },
            org,
            'ultra',
        );
        expect(codeManagement.getListMembers).toHaveBeenCalledWith(
            expect.objectContaining({ requireComplete: true }),
            PlatformType.BITBUCKET,
        );
    });
});

describe('a command counts only as each platform stores it', () => {
    const body = '@kody review -m ultra';
    const cases = [
        {
            name: 'GitLab, by the user id',
            webhook: {
                platformType: PlatformType.GITLAB,
                payload: {
                    user: { id: 7, name: 'Dev', username: 'dev' },
                    object_attributes: { id: 11, note: body },
                    merge_request: { iid: 5 },
                    project: { id: 9, name: 'ledger', path_with_namespace: 'acme/ledger' },
                },
            },
            canWrite: true,
            members: [],
            real: storedBy('dev', '7'),
            // Same display name, another account.
            storedOther: storedBy('Dev', '8'),
            read: { commentId: 11, pullRequestNumber: 5 },
        },
        {
            name: 'Bitbucket Cloud, by the uuid',
            webhook: {
                platformType: PlatformType.BITBUCKET,
                payload: {
                    actor: { uuid: '{abc}', display_name: 'Dev' },
                    comment: { id: 11, content: { raw: body } },
                    pullrequest: { id: 5 },
                    repository: { uuid: '{r1}', name: 'ledger' },
                },
            },
            canWrite: undefined,
            members: [{ id: '{abc}' }],
            real: storedBy('dev', 'abc'),
            storedOther: storedBy('dev', 'zzz'),
            read: { commentId: 11, pullRequestNumber: 5 },
        },
        {
            name: 'Bitbucket Data Center, by the username',
            webhook: {
                platformType: PlatformType.BITBUCKET,
                payload: {
                    isDataCenterEvent: true,
                    actor: { name: 'dev', id: 7 },
                    comment: { id: 11, text: body },
                    pullrequest: { id: 5, toRef: { repository: { id: 42 } } },
                },
            },
            canWrite: true,
            members: [],
            real: storedBy('DEV', '7'),
            storedOther: storedBy('other', '8'),
            read: { commentId: 11, pullRequestNumber: 5 },
        },
        {
            name: 'Azure Repos, by the author id, in its thread',
            webhook: {
                platformType: PlatformType.AZURE_REPOS,
                payload: {
                    resource: {
                        comment: {
                            id: 3,
                            content: body,
                            author: { id: 'guid-1', displayName: 'Dev' },
                            _links: { threads: { href: 'https://x/threads/12' } },
                        },
                        pullRequest: { pullRequestId: 5, repository: { id: 'r1', name: 'ledger' } },
                    },
                },
            },
            canWrite: undefined,
            members: [{ id: 'd', name: 'Dev' }],
            // Azure may store the text with Windows line endings.
            real: { ...storedBy('dev@x', 'GUID-1'), body: `${body}\r\n` },
            storedOther: storedBy('dev@x', 'guid-9'),
            read: { commentId: 3, pullRequestNumber: 5, threadId: 12 },
        },
        {
            name: 'Forgejo, by the login',
            webhook: {
                platformType: PlatformType.FORGEJO,
                payload: {
                    comment: { id: 11, body, user: { login: 'dev', id: 3 } },
                    issue: { number: 5 },
                    repository: { id: 9, full_name: 'acme/ledger' },
                },
            },
            canWrite: true,
            members: [],
            real: storedBy('Dev', '3'),
            storedOther: storedBy('other', '4'),
            read: { commentId: 11, pullRequestNumber: 5 },
        },
    ];

    it.each(cases)('$name', async (c) => {
        const real = service(c.canWrite as any, c.members, c.real);
        await expect(
            reviewCommandAccess(real as any, c.webhook, org, 'ultra'),
        ).resolves.toBe('write');
        expect(real.readComment).toHaveBeenCalledWith(
            expect.objectContaining(c.read),
            c.webhook.platformType,
        );
        // A delivery naming a writer, of a comment someone else wrote.
        await expect(
            reviewCommandAccess(
                service(c.canWrite as any, c.members, c.storedOther) as any,
                c.webhook,
                org,
                'ultra',
            ),
        ).resolves.toBe('none');
        // Another text under the same id, or no such comment.
        await expect(
            reviewCommandAccess(
                service(c.canWrite as any, c.members, { ...c.real, body: 'thanks!' }) as any,
                c.webhook,
                org,
                'ultra',
            ),
        ).resolves.toBe('none');
        await expect(
            reviewCommandAccess(
                service(c.canWrite as any, c.members, null) as any,
                c.webhook,
                org,
                'ultra',
            ),
        ).resolves.toBe('none');
        // The platform cannot say.
        const unanswered = service(c.canWrite as any, c.members, c.real);
        unanswered.readComment.mockResolvedValue(undefined as any);
        await expect(
            reviewCommandAccess(unanswered as any, c.webhook, org, 'ultra'),
        ).resolves.toBe('unknown');
    });
});

describe('commenterOf', () => {
    it("reads Forgejo's commenter from the comment, not the event", () => {
        expect(
            commenterOf({
                platformType: PlatformType.FORGEJO,
                payload: {
                    comment: { user: { login: 'dev', id: 3 } },
                    sender: { login: 'bot', id: 1 },
                },
            }),
        ).toEqual({ login: 'dev', id: 3 });
    });
});

describe('eventSenderOf', () => {
    it('reads the Forgejo sender (#2790 review)', () => {
        expect(
            eventSenderOf({
                platformType: PlatformType.FORGEJO,
                payload: { sender: { login: 'bob', id: 7 } },
            } as any),
        ).toEqual({ login: 'bob', id: 7 });
    });
});

// The id each host's members list stores, and the handle team membership is
// asked with: what the list of who can dismiss findings is matched against.
describe('threadPersonOf', () => {
    it.each([
        [
            'GitHub',
            PlatformType.GITHUB,
            { comment: { user: { id: 11, login: 'dev-one' } } },
            { id: 11, handle: 'dev-one' },
        ],
        [
            'GitLab',
            PlatformType.GITLAB,
            { user: { id: 12, username: 'dev-two', name: 'Dev Two' } },
            { id: 12, handle: 'dev-two' },
        ],
        [
            'Bitbucket Cloud',
            PlatformType.BITBUCKET,
            {
                actor: {
                    uuid: '{aaaa-bbbb}',
                    nickname: 'dev-three',
                    display_name: 'Dev Three',
                },
            },
            { id: 'aaaa-bbbb', handle: 'dev-three' },
        ],
        [
            'Bitbucket Data Center',
            PlatformType.BITBUCKET,
            { actor: { name: 'dev.four', id: 4, displayName: 'Dev Four' } },
            { id: 'dev.four', handle: 'dev.four' },
        ],
        [
            'Azure Repos',
            PlatformType.AZURE_REPOS,
            {
                resource: {
                    comment: {
                        author: {
                            id: '0000-guid',
                            descriptor: 'aad.ZGV2',
                            uniqueName: 'dev@example.com',
                            displayName: 'Dev Five',
                        },
                    },
                },
            },
            {
                id: 'aad.ZGV2',
                handle: 'dev@example.com',
                aliases: ['0000-guid'],
            },
        ],
        [
            'Forgejo',
            PlatformType.FORGEJO,
            {
                comment: { user: { id: 16, login: 'dev-six' } },
                sender: { id: 99, login: 'someone-else' },
            },
            { id: 16, handle: 'dev-six' },
        ],
    ])('on %s', (_name, platformType, payload, person) => {
        expect(threadPersonOf({ platformType, payload })).toEqual(person);
    });

    it('names nobody it cannot read', () => {
        expect(
            threadPersonOf({
                platformType: PlatformType.AZURE_REPOS,
                payload: { resource: { comment: { author: {} } } },
            }),
        ).toEqual({});
    });

    it('keeps the identity GUID of an Azure author with no descriptor as an alias', () => {
        expect(
            threadPersonOf({
                platformType: PlatformType.AZURE_REPOS,
                payload: { resource: { comment: { author: { id: 'guid' } } } },
            }),
        ).toEqual({ aliases: ['guid'] });
    });
});
