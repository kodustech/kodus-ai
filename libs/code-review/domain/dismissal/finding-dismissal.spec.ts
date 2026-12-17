import { findingDismissalSchema } from '@libs/core/infrastructure/config/types/general/finding-dismissal';
import {
    createDismissalJudge,
    findingDismissalListOf,
    normalizePersonId,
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
