import {
    isInScope,
    parseScope,
    repositoriesNamed,
    scopeOf,
} from './mcp-repository-scope';

const scope = [{ id: '42', names: ['api', 'acme/api'] }];

describe('repositoriesNamed — every repository a tool call names', () => {
    it.each([
        [
            'an object with id and name',
            { repository: { id: '42', name: 'api' } },
            [['42', 'api']],
        ],
        ['a bare name', { repository: 'api' }, [['api']]],
        [
            'an owner and a name',
            { repository: { owner: 'acme', name: 'api' } },
            [['api', 'acme/api']],
        ],
        ['an id', { repositoryId: '42' }, [['42']]],
        ['a numeric id', { repositoryId: 42 }, [['42']]],
        ['a name', { repositoryName: 'api' }, [['api']]],
        [
            'a filter',
            { filters: { repository: { id: '42', name: 'api' } } },
            [['42', 'api']],
        ],
        ['a rule', { kodyRule: { repositoryId: '42' } }, [['42']]],
        [
            'a list',
            { repositories: [{ id: '1', name: 'a' }, 'b'] },
            [['1', 'a'], ['b']],
        ],
        ['a list of ids', { repositoryIds: ['1', '2'] }, [['1'], ['2']]],
        ['an item of a list', { items: [{ repositoryId: '7' }] }, [['7']]],
    ])('%s', (_label, args, expected) => {
        expect(repositoriesNamed(args)).toEqual(expected);
    });

    it.each([
        ['no repository', { teamId: 't', filters: { state: 'opened' } }],
        [
            'the scope of every repository',
            { kodyRule: { repositoryId: 'global' } },
        ],
        ['an empty value', { repositoryId: '', repository: undefined }],
        ['nothing', undefined],
    ])('%s names none', (_label, args) => {
        expect(repositoriesNamed(args)).toEqual([]);
    });
});

describe('isInScope — one repository of the scope answers to every value given', () => {
    it.each([
        ['its id', ['42']],
        ['its name', ['api']],
        ['its name in another case', ['API']],
        ['its name with the owner', ['acme/api']],
        ['its id and its name', ['42', 'api']],
    ])('%s is in scope', (_label, repository) => {
        expect(isInScope(scope, repository)).toBe(true);
    });

    it.each([
        ['another id', ['43']],
        ['another name', ['billing']],
        ['its name under another owner', ['api', 'other/api']],
        ['its id with another name', ['42', 'billing']],
        ['another id with its name', ['43', 'api']],
    ])('%s is not', (_label, repository) => {
        expect(isInScope(scope, repository)).toBe(false);
    });

    it('an empty scope holds nothing', () => {
        expect(isInScope([], ['42'])).toBe(false);
    });
});

describe('scopeOf — a stored repository as a scope entry', () => {
    it('lists the bare name and the name with its owner', () => {
        expect(
            scopeOf({ id: 42, name: 'api', organizationName: 'acme' }),
        ).toEqual({ id: '42', names: ['api', 'acme/api'] });
        expect(
            scopeOf({ id: '42', name: 'api', full_name: 'acme/api' }),
        ).toEqual({ id: '42', names: ['api', 'acme/api'] });
        expect(
            scopeOf({ id: '42', name: 'acme/api', organizationName: 'acme' }),
        ).toEqual({ id: '42', names: ['acme/api'], short: ['api'] });
    });

    it('is nothing without an id', () => {
        expect(scopeOf({ name: 'api' })).toBeUndefined();
    });
});

describe('parseScope — a scope read from a token', () => {
    it('reads a list of entries', () => {
        expect(parseScope([{ id: '42', names: ['api'] }])).toEqual([
            { id: '42', names: ['api'] },
        ]);
    });

    it('reads no scope from what is not a list', () => {
        expect(parseScope(undefined)).toBeUndefined();
        expect(parseScope('42')).toBeUndefined();
    });

    it('reads an entry it cannot understand as a scope that holds nothing', () => {
        expect(parseScope([{ id: '42' }])).toEqual([]);
        expect(parseScope(['42'])).toEqual([]);
    });
});

describe('isInScope — the spellings clients use for a stored repository', () => {
    const gitlab = scopeOf({
        id: '7',
        name: 'group/project',
        organizationName: 'group',
        http_url: 'https://gitlab.com/group/project',
    })!;
    const bitbucket = scopeOf({
        id: '{b1}',
        name: 'My Project',
        organizationName: 'acme',
        http_url: 'https://bitbucket.org/acme/my-project',
    })!;

    it.each([
        [
            'a GitLab owner and name',
            gitlab,
            { owner: 'group', name: 'project' },
        ],
        ['a GitLab project id and name', gitlab, { id: '7', name: 'project' }],
        ['a GitLab full path', gitlab, 'group/project'],
        [
            'a Bitbucket workspace and slug in full',
            bitbucket,
            'acme/my-project',
        ],
        [
            'a Bitbucket workspace and slug',
            bitbucket,
            { owner: 'acme', name: 'my-project' },
        ],
        ['a Bitbucket display name', bitbucket, { name: 'My Project' }],
    ])('accepts %s', (_label, entry, repository) => {
        for (const named of repositoriesNamed({ repository })) {
            expect(isInScope([entry], named)).toBe(true);
        }
    });

    it('reads a repositoryId and a repositoryName side by side as one repository', () => {
        const named = repositoriesNamed({
            repositoryId: '7',
            repositoryName: 'project',
        });
        expect(named).toEqual([['7', 'project']]);
        expect(named.every((r) => isInScope([gitlab], r))).toBe(true);
        for (const outsider of [
            { repositoryId: '8', repositoryName: 'project' },
            { repositoryId: '7', repositoryName: 'other' },
            { repositoryId: '7', repositoryName: '' },
        ]) {
            expect(
                repositoriesNamed(outsider).every((r) =>
                    isInScope([gitlab], r),
                ),
            ).toBe(false);
        }
    });

    it('refuses a short name alone: another group can hold a project of that name', () => {
        for (const repository of [
            { name: 'project' },
            'project',
            { name: 'my-project' },
        ]) {
            for (const named of repositoriesNamed({ repository })) {
                expect(isInScope([gitlab, bitbucket], named)).toBe(false);
            }
        }
    });

    it('refuses a short name beside the full name of another entry', () => {
        const other = scopeOf({ id: '8', name: 'other/thing' })!;
        for (const named of repositoriesNamed({
            repository: { id: '8', name: 'project' },
        })) {
            expect(isInScope([gitlab, other], named)).toBe(false);
        }
    });

    it('refuses a repository outside the selection under any spelling', () => {
        for (const repository of [
            { owner: 'group', name: 'other' },
            'group/other',
            { name: 'other-slug' },
            { owner: 'other', name: 'project' },
        ]) {
            for (const named of repositoriesNamed({ repository })) {
                expect(isInScope([gitlab, bitbucket], named)).toBe(false);
            }
        }
    });
});
