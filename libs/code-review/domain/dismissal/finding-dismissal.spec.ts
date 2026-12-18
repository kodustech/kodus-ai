import { findingDismissalSchema } from '@libs/core/infrastructure/config/types/general/finding-dismissal';
import {
    createDismissalJudge,
    findingDismissalListOf,
    normalizePersonId,
    repositoryDismissalJudge,
    withRepositoryFindingDismissal,
} from './finding-dismissal';

describe('findingDismissalSchema', () => {
    it('accepts provider ids and team slugs', () => {
        expect(
            findingDismissalSchema.parse({
                users: [' 123 ', '{ab-cd}'],
                teams: ['platform'],
            }),
        ).toEqual({ users: ['123', '{ab-cd}'], teams: ['platform'] });
    });

    it('rejects an entry made only of invisible characters', () => {
        expect(
            findingDismissalSchema.safeParse({ users: ['\u200b\u2060'] })
                .success,
        ).toBe(false);
        expect(
            findingDismissalSchema.safeParse({ teams: [' \ufeff '] }).success,
        ).toBe(false);
        expect(
            findingDismissalSchema.safeParse({ users: ['\u200b42'] }).success,
        ).toBe(true);
    });

    it('rejects an empty entry and unknown keys', () => {
        expect(findingDismissalSchema.safeParse({ users: [''] }).success).toBe(
            false,
        );
        expect(
            findingDismissalSchema.safeParse({ users: [], logins: ['a'] })
                .success,
        ).toBe(false);
    });
});

describe('findingDismissalListOf', () => {
    it('is undefined without a setting or with both lists empty: anyone dismisses, as before', () => {
        expect(findingDismissalListOf(undefined)).toBeUndefined();
        expect(findingDismissalListOf({})).toBeUndefined();
        expect(
            findingDismissalListOf({
                findingDismissal: { users: [], teams: [] },
            }),
        ).toBeUndefined();
    });

    it('normalizes the listed ids and keeps the teams', () => {
        const list = findingDismissalListOf({
            findingDismissal: { users: ['{AB-CD}', '42'], teams: ['Leads'] },
        });
        expect([...list!.users]).toEqual(['ab-cd', '42']);
        expect(list!.teams).toEqual(['Leads']);
    });

    it('drops invisible characters from the listed ids and teams', () => {
        const list = findingDismissalListOf({
            findingDismissal: {
                users: ['\u200b42\u200d'],
                teams: ['\ufeffacme/leads '],
            },
        });
        expect([...list!.users]).toEqual(['42']);
        expect(list!.teams).toEqual(['acme/leads']);
    });

    it('ignores entries that are not strings, as a hand-written config can hold', () => {
        const list = findingDismissalListOf({
            findingDismissal: { users: [7, null, ''] as never, teams: [] },
        });
        expect([...list!.users]).toEqual(['7']);
    });
});

describe('normalizePersonId', () => {
    it('reads numbers, braces and case the same way on every side', () => {
        expect(normalizePersonId(42)).toBe('42');
        expect(normalizePersonId('{AB-CD}')).toBe('ab-cd');
        expect(normalizePersonId('  ')).toBeUndefined();
        expect(normalizePersonId(null)).toBeUndefined();
    });

    it('folds the case of GUIDs, which hosts print either way', () => {
        expect(normalizePersonId('6F9619FF-8B86-D011-B42D-00C04FC964FF')).toBe(
            '6f9619ff-8b86-d011-b42d-00c04fc964ff',
        );
        expect(
            normalizePersonId('{6F9619FF-8B86-D011-B42D-00C04FC964FF}'),
        ).toBe(normalizePersonId('6f9619ff-8b86-d011-b42d-00c04fc964ff'));
    });

    it('keeps the case of an Azure descriptor, whose encoded part is case-sensitive', () => {
        expect(normalizePersonId('aad.NzQxZTk2Mz')).toBe('aad.NzQxZTk2Mz');
        expect(normalizePersonId('aad.NzQxZTk2Mz')).not.toBe(
            normalizePersonId('aad.nzqxztk2mz'),
        );
    });

    it('drops invisible characters, which survive a trim', () => {
        expect(normalizePersonId('\u200b42\u2060')).toBe('42');
        expect(normalizePersonId('\u200b')).toBeUndefined();
    });
});

describe('createDismissalJudge', () => {
    const list = (users: string[], teams: string[] = []) =>
        findingDismissalListOf({ findingDismissal: { users, teams } })!;

    it('allows a listed user by id, without asking for any team', async () => {
        const membership = jest.fn();
        const judge = createDismissalJudge(list(['42'], ['leads']), membership);
        await expect(judge.standing({ id: '42', handle: 'ana' })).resolves.toBe(
            'allowed',
        );
        expect(membership).not.toHaveBeenCalled();
    });

    it('matches a user by another id the host gives for the same person', async () => {
        const judge = createDismissalJudge(
            list(['6f9619ff-8b86-d011-b42d-00c04fc964ff']),
            jest.fn(),
        );
        await expect(
            judge.standing({
                id: 'aad.NzQxZTk2Mz',
                aliases: ['6F9619FF-8B86-D011-B42D-00C04FC964FF'],
            }),
        ).resolves.toBe('allowed');
    });

    it('does not match a user by handle: a name can be chosen, an id cannot', async () => {
        const judge = createDismissalJudge(list(['ana']), jest.fn());
        await expect(judge.standing({ id: '7', handle: 'ana' })).resolves.toBe(
            'not-allowed',
        );
    });

    it('allows a member of a listed team', async () => {
        const membership = jest
            .fn()
            .mockImplementation(async (team: string) =>
                team === 'leads' ? 'member' : 'not-member',
            );
        const judge = createDismissalJudge(
            list([], ['devs', 'leads']),
            membership,
        );
        await expect(judge.standing({ id: '7', handle: 'ana' })).resolves.toBe(
            'allowed',
        );
        expect(membership).toHaveBeenCalledWith('devs', 'ana');
    });

    it('stops at the first team that says member', async () => {
        const membership = jest.fn().mockResolvedValue('member');
        const judge = createDismissalJudge(
            list([], ['leads', 'devs', 'ops']),
            membership,
        );
        await expect(judge.standing({ id: '7', handle: 'ana' })).resolves.toBe(
            'allowed',
        );
        expect(membership).toHaveBeenCalledTimes(1);
        expect(membership).toHaveBeenCalledWith('leads', 'ana');
    });

    it('asks the host about one team at a time', async () => {
        let inFlight = 0;
        let most = 0;
        const membership = jest.fn().mockImplementation(async () => {
            inFlight += 1;
            most = Math.max(most, inFlight);
            await new Promise((resolve) => setImmediate(resolve));
            inFlight -= 1;
            return 'not-member';
        });
        const judge = createDismissalJudge(
            list([], ['a', 'b', 'c', 'd']),
            membership,
        );
        await expect(judge.standing({ id: '7', handle: 'ana' })).resolves.toBe(
            'not-allowed',
        );
        expect(membership).toHaveBeenCalledTimes(4);
        expect(most).toBe(1);
    });

    it('is unavailable when no team says member and one could not be checked', async () => {
        const membership = jest
            .fn()
            .mockImplementation(async (team: string) =>
                team === 'leads' ? 'unavailable' : 'not-member',
            );
        const judge = createDismissalJudge(
            list([], ['devs', 'leads']),
            membership,
        );
        await expect(judge.standing({ id: '7', handle: 'ana' })).resolves.toBe(
            'unavailable',
        );
    });

    it('treats a membership lookup that throws as unavailable', async () => {
        const judge = createDismissalJudge(
            list([], ['leads']),
            jest.fn().mockRejectedValue(new Error('boom')),
        );
        await expect(judge.standing({ id: '7', handle: 'ana' })).resolves.toBe(
            'unavailable',
        );
    });

    it('cannot check a team without a handle', async () => {
        const membership = jest.fn();
        const judge = createDismissalJudge(list([], ['leads']), membership);
        await expect(judge.standing({ id: '7' })).resolves.toBe('unavailable');
        expect(membership).not.toHaveBeenCalled();
    });

    it('is not allowed with nobody to judge', async () => {
        const judge = createDismissalJudge(list(['42']), jest.fn());
        await expect(judge.standing(undefined)).resolves.toBe('not-allowed');
        await expect(judge.standing({})).resolves.toBe('not-allowed');
    });

    it('asks the host once per team and handle', async () => {
        const membership = jest.fn().mockResolvedValue('not-member');
        const judge = createDismissalJudge(list([], ['Leads']), membership);
        await judge.standing({ id: '1', handle: 'Ana' });
        await judge.standing({ id: '2', handle: 'ana' });
        expect(membership).toHaveBeenCalledTimes(1);
    });

    it('records how many team checks it made', async () => {
        const judge = createDismissalJudge(
            list([], ['a', 'b']),
            jest.fn().mockResolvedValue('not-member'),
        );
        await judge.standing({ id: '1', handle: 'ana' });
        expect(judge.teamChecks()).toBe(2);
    });
});

describe('repositoryDismissalJudge', () => {
    const host = { getApprovalTeamMembership: jest.fn() };
    const org = { organizationId: 'org-1', teamId: 'team-1' };
    const repository = { id: 'repo-1', name: 'billing-api' };
    // The resolved config, as getConfig returns it with invalid settings.
    const invalid = (
        rest: { findingDismissalUnreadable?: boolean } = {},
    ): {
        reviewSettingsError: string;
        findingDismissalUnreadable?: boolean;
    } => ({
        reviewSettingsError: 'Risk or approval settings are invalid',
        ...rest,
    });

    it('confirms nobody when invalid review settings dropped a list', async () => {
        const judge = repositoryDismissalJudge(
            invalid({ findingDismissalUnreadable: true }),
            host,
            org,
            repository,
        );
        await expect(
            judge!.standing({ id: '42', handle: 'ana' }),
        ).resolves.toBe('unavailable');
        expect(judge!.teamChecks()).toBe(0);
        expect(host.getApprovalTeamMembership).not.toHaveBeenCalled();
    });

    it('is undefined when invalid review settings dropped no list: anyone, as before', () => {
        expect(
            repositoryDismissalJudge(invalid(), host, org, repository),
        ).toBeUndefined();
    });

    it('judges by the list otherwise', async () => {
        const judge = repositoryDismissalJudge(
            { findingDismissal: { users: ['42'] } },
            host,
            org,
            repository,
        );
        await expect(judge!.standing({ id: '42' })).resolves.toBe('allowed');
        expect(
            repositoryDismissalJudge({}, host, org, repository),
        ).toBeUndefined();
    });
});

describe('withRepositoryFindingDismissal', () => {
    it("takes the repository's unreadable mark and drops a directory's", () => {
        expect(
            withRepositoryFindingDismissal(
                { findingDismissalUnreadable: true, other: 1 },
                {},
            ),
        ).toEqual({ other: 1 });
        expect(
            withRepositoryFindingDismissal(
                { other: 1 },
                { findingDismissalUnreadable: true },
            ),
        ).toEqual({ other: 1, findingDismissalUnreadable: true });
    });
});
