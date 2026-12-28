import { describeFields, titleOf } from './proposal-text';

const known = {
    organizationId: 'org-1',
    teamId: 'team-1',
    rules: [
        { uuid: 'r1', title: 'No console.log' },
        { uuid: 'r2', title: 'Tests for endpoints' },
    ],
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

    it('says rules by their titles, and their ids only when one is not known', () => {
        expect(describeCall({ ruleIds: ['r1', 'r2'], status: 'paused' })).toBe(
            'Rule: No console.log, Tests for endpoints · Status: paused',
        );
        expect(describeCall({ ruleIds: ['r1', 'r9'] })).toBe(
            'Rule IDs: r1, r9',
        );
        expect(describeCall({ uuid: 'r1', title: 'No logs' })).toBe(
            'Existing rule: No console.log · Title: No logs',
        );
    });

    it('says notifications by their names in the settings', () => {
        expect(
            describeCall({ events: ['review.failed'], to: 'channel' }),
        ).toMatch(/^Notifications: (?!review\.failed).+ · To: channel$/);
    });

    it('leaves out the workspace they are in, however it is written, and no other', () => {
        const at = (organizationId: string) =>
            describeCall({
                organizationAndTeamData: { organizationId, teamId: 'team-1' },
                name: 'x',
            });
        expect(at('org-1')).toBe('Name: x');
        expect(at('org-2')).toContain('Organization ID: org-2');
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
