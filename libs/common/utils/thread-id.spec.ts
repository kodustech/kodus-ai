import { createThreadId } from './thread-id';

const FIRST = {
    organizationId: '11111111-1111-4111-8111-111111111111',
    teamId: '22222222-2222-4222-8222-222222222222',
    userId: '33333333-3333-4333-8333-333333333333',
};
const SECOND = {
    organizationId: '44444444-4444-4444-8444-444444444444',
    teamId: '55555555-5555-4555-8555-555555555555',
    userId: '66666666-6666-4666-8666-666666666666',
};

const idOf = (identifiers: Record<string, string>, prefix = 'cmc') =>
    createThreadId(identifiers, { prefix }).id;

describe('createThreadId', () => {
    it('gives the same identifiers the same thread, in any order', () => {
        expect(idOf(FIRST)).toBe(idOf({ ...FIRST }));
        expect(idOf(FIRST)).toBe(
            idOf({
                userId: FIRST.userId,
                teamId: FIRST.teamId,
                organizationId: FIRST.organizationId,
            }),
        );
    });

    it('keeps the prefix and stays within 32 characters', () => {
        expect(idOf(FIRST)).toMatch(/^TR-cmc-[0-9a-f]{25}$/);
        expect(idOf(FIRST, 'vbl')).toMatch(/^TR-vbl-[0-9a-f]{25}$/);
        expect(createThreadId(FIRST).id).toMatch(/^TR-[0-9a-f]{29}$/);
    });

    it('gives each conversation of a person its own thread', () => {
        expect(idOf({ ...FIRST, conversationId: 'a' })).not.toBe(idOf(FIRST));
        expect(idOf({ ...FIRST, conversationId: 'a' })).not.toBe(
            idOf({ ...FIRST, conversationId: 'b' }),
        );
    });

    it.each([
        ['another organization', { ...SECOND, conversationId: 'BX_OL[Q' }],
        [
            'another person of the organization',
            { ...FIRST, userId: SECOND.userId, conversationId: 'CCIU[O\\' },
        ],
    ])(
        'never gives %s the thread of the first, whatever conversation id it sends',
        (_who, identifiers) => {
            expect(idOf(identifiers)).not.toBe(idOf(FIRST));
        },
    );

    it('does not read a value as another identifier', () => {
        expect(idOf({ a: '1-b-2' })).not.toBe(idOf({ a: '1', b: '2' }));
        expect(idOf({ a: '1', b: '2-c-3' })).not.toBe(
            idOf({ a: '1', b: '2', c: '3' }),
        );
    });

    it('tells a number from nothing else than its text', () => {
        expect(idOf({ issueId: 7 as any })).toBe(idOf({ issueId: '7' }));
        expect(idOf({ issueId: '7' })).not.toBe(idOf({ issueId: '70' }));
    });

    it('refuses an empty identifier, none at all, more than five, or a long prefix', () => {
        expect(() => createThreadId({})).toThrow();
        expect(() => createThreadId({ a: '' })).toThrow();
        expect(() => createThreadId({ a: undefined })).toThrow();
        expect(() =>
            createThreadId({ a: '1', b: '2', c: '3', d: '4', e: '5', f: '6' }),
        ).toThrow();
        expect(() => createThreadId({ a: '1' }, { prefix: 'long' })).toThrow();
    });
});

describe('createThreadId — the id a thread had before the digest', () => {
    it('carries the earlier id, as the earlier generator made it', () => {
        expect(
            createThreadId(
                {
                    organizationId: 'org-1',
                    teamId: 'team-1',
                    repositoryId: '101',
                    userId: '202',
                    issueId: '303',
                },
                { prefix: 'vbl' },
            ).metadata.legacyThreadId,
        ).toBe('TR-vbl-gb2jv1');
        expect(
            createThreadId(
                { organizationId: 'org-1', userId: 'u' },
                { prefix: 'cmc' },
            ).metadata.legacyThreadId,
        ).toBe('TR-cmc-bdld4e');
    });

    it('keeps the current id the digest', () => {
        const thread = createThreadId(
            { organizationId: 'org-1', userId: 'u' },
            { prefix: 'cmc' },
        );
        expect(thread.id).not.toBe(thread.metadata.legacyThreadId);
        expect(thread.id).toMatch(/^TR-cmc-[0-9a-f]{25}$/);
    });
});
