import { describeFields, titleOf } from './proposal-text';

const known = {
    teamId: 'team-1',
    repositories: [{ id: '7', name: 'api', full_name: 'acme/api' }],
};
const describeCall = (call: object) =>
    describeFields(
        Object.entries(call).map(([name, value]) => ({ name, value })),
        known,
    );

describe('describeFields', () => {
    it('says a short call in one line, with the repository by its name', () => {
        expect(
            describeCall({ teamId: 'team-1', repositoryId: 7, prNumber: 3 }),
        ).toBe('Repository: acme/api · PR number: 3');
    });

    it('leaves nothing else out: another team, an unknown repository, empty values', () => {
        expect(
            describeCall({
                teamId: 'team-2',
                repositoryId: '8',
                enabled: false,
                note: '',
                tags: [],
                extra: null,
            }),
        ).toBe(
            'Team ID: team-2 · Repository ID: 8 · Enabled: no · Note: empty · Tags: none · Extra: empty',
        );
    });

    it('writes nested and long values in lines of their own', () => {
        expect(
            describeCall({
                rule: 'first\nsecond',
                examples: [{ snippet: 'x', isCorrect: true }],
                options: { repositoryId: '7', paths: ['a', 'b'] },
            }),
        ).toBe(
            [
                'Rule:',
                '  first',
                '  second',
                'Examples:',
                '  1:',
                '    Snippet: x',
                '    Is correct: yes',
                'Options:',
                '  Repository: acme/api',
                '  Paths: a, b',
            ].join('\n'),
        );
    });
});

describe('titleOf', () => {
    const change = (title: string) => ({ actionId: 'a', title, text: '' });
    it('is what they all do, or how many they are', () => {
        expect(titleOf([change('Review'), change('Review')])).toBe('Review');
        expect(titleOf([change('Review'), change('Rename')])).toBe('2 changes');
    });
});
