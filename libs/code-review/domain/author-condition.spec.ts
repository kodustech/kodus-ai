import { matchAuthor, memoizeTeamMembership } from './author-condition';

describe('matchAuthor', () => {
    const never = jest.fn();
    beforeEach(() => never.mockReset());

    it('matches a listed login, trimmed and case-insensitive, without asking the provider', async () => {
        expect(
            await matchAuthor(
                { authors: [' Alice '], teams: ['acme/backend'] },
                'ALICE',
                never,
            ),
        ).toBe('match');
        expect(never).not.toHaveBeenCalled();
    });

    it('ignores invisible format characters pasted into a login', async () => {
        expect(
            await matchAuthor(
                { authors: ['​dependabot[bot]‍'] },
                'dependabot[bot]﻿',
                never,
            ),
        ).toBe('match');
    });

    it('matches a member of a listed team and stops at the first member', async () => {
        const membership = jest
            .fn()
            .mockResolvedValueOnce('not-member')
            .mockResolvedValueOnce('member');
        expect(
            await matchAuthor(
                { teams: ['acme/docs', 'acme/backend', 'acme/web'] },
                'bob',
                membership,
            ),
        ).toBe('match');
        expect(membership.mock.calls).toEqual([
            ['acme/docs', 'bob'],
            ['acme/backend', 'bob'],
        ]);
    });

    it('is no match when no login matches and every team answers not-member', async () => {
        expect(
            await matchAuthor(
                { authors: ['alice'], teams: ['acme/backend'] },
                'bob',
                async () => 'not-member',
            ),
        ).toBe('no-match');
    });

    it('is unknown, never no match, when a team could not be read', async () => {
        const membership = jest
            .fn()
            .mockResolvedValueOnce('unavailable')
            .mockResolvedValueOnce('not-member');
        expect(
            await matchAuthor(
                { teams: ['acme/backend', 'acme/web'] },
                'bob',
                membership,
            ),
        ).toBe('unknown');
    });

    it('is unknown without an author login', async () => {
        expect(await matchAuthor({ authors: ['alice'] }, '  ', never)).toBe(
            'unknown',
        );
        expect(never).not.toHaveBeenCalled();
    });

    it('is no match when nothing is listed', async () => {
        expect(await matchAuthor({}, 'alice', never)).toBe('no-match');
    });
});

describe('memoizeTeamMembership', () => {
    it('asks the provider once per team and author, whatever the team case', async () => {
        const resolve = jest.fn().mockResolvedValue('member');
        const membership = memoizeTeamMembership(resolve);
        await membership('acme/Backend', 'bob');
        await membership('ACME/backend', 'bob');
        await membership('acme/backend', 'carol');
        expect(resolve).toHaveBeenCalledTimes(2);
    });

    it('treats a provider error or no provider as unavailable', async () => {
        const failing = memoizeTeamMembership(async () => {
            throw new Error('boom');
        });
        expect(await failing('acme/backend', 'bob')).toBe('unavailable');
        expect(
            await memoizeTeamMembership(undefined)('acme/backend', 'bob'),
        ).toBe('unavailable');
    });
});
