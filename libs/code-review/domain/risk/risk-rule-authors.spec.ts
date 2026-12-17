import type { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import type { RiskCriterion } from '@libs/core/infrastructure/config/types/general/risk-assessment';
import type { TeamMembership } from '../author-condition';
import { riskRulesOutOfAuthorScope } from './risk-rule-authors';

const files = (...paths: string[]) =>
    paths.map((filename) => ({
        filename,
        status: 'modified',
        additions: 1,
        deletions: 1,
    })) as FileChange[];
const rule = (over: Partial<RiskCriterion> = {}): RiskCriterion => ({
    id: 'payments',
    name: 'Payments',
    enabled: true,
    instructions: 'Check charge changes.',
    ...over,
});
const teams =
    (answers: Record<string, TeamMembership>) =>
    async (team: string): Promise<TeamMembership> =>
        answers[team] ?? 'not-member';
const scope = (
    criteria: RiskCriterion[],
    author: string | undefined,
    membership = teams({}),
    changed = files('src/pay.ts'),
) => riskRulesOutOfAuthorScope(criteria, changed, author, membership);

it('leaves every rule in scope when none names an author or team', async () => {
    const membership = jest.fn();
    expect(await scope([rule()], 'bob', membership)).toEqual({
        outOfScope: [],
        unverified: [],
    });
    expect(membership).not.toHaveBeenCalled();
});

it('keeps a rule for a listed author and leaves it out for anyone else', async () => {
    const criteria = [rule({ authors: ['alice'] })];
    expect((await scope(criteria, 'Alice')).outOfScope).toEqual([]);
    expect((await scope(criteria, 'bob')).outOfScope).toEqual(['payments']);
});

it('keeps a rule for a member of a listed team', async () => {
    const criteria = [rule({ authorTeams: ['acme/payments'] })];
    expect(
        (await scope(criteria, 'bob', teams({ 'acme/payments': 'member' })))
            .outOfScope,
    ).toEqual([]);
    expect((await scope(criteria, 'bob')).outOfScope).toEqual(['payments']);
});

it('leaves a rule out for an excluded author or a member of an excluded team', async () => {
    expect(
        (
            await scope(
                [rule({ excludedAuthors: ['dependabot[bot]'] })],
                'dependabot[bot]',
            )
        ).outOfScope,
    ).toEqual(['payments']);
    expect(
        (
            await scope(
                [rule({ excludedAuthorTeams: ['acme/interns'] })],
                'bob',
                teams({ 'acme/interns': 'member' }),
            )
        ).outOfScope,
    ).toEqual(['payments']);
    expect(
        (await scope([rule({ excludedAuthors: ['carol'] })], 'bob')).outOfScope,
    ).toEqual([]);
});

it('lets an exclusion win over an inclusion', async () => {
    const criteria = [
        rule({ authorTeams: ['acme/payments'], excludedAuthors: ['bob'] }),
    ];
    expect(
        (await scope(criteria, 'bob', teams({ 'acme/payments': 'member' })))
            .outOfScope,
    ).toEqual(['payments']);
});

it('keeps a rule whose team could not be read, on either side, and reports it', async () => {
    const unreadable = teams({ 'acme/payments': 'unavailable' });
    expect(
        await scope(
            [rule({ authorTeams: ['acme/payments'] })],
            'bob',
            unreadable,
        ),
    ).toEqual({ outOfScope: [], unverified: ['payments'] });
    expect(
        await scope(
            [rule({ excludedAuthorTeams: ['acme/payments'] })],
            'bob',
            unreadable,
        ),
    ).toEqual({ outOfScope: [], unverified: ['payments'] });
});

it('still leaves a rule out when the inclusion is a certain no, whatever an exclusion could not read', async () => {
    expect(
        await scope(
            [
                rule({
                    authors: ['alice'],
                    excludedAuthorTeams: ['acme/payments'],
                }),
            ],
            'bob',
            teams({ 'acme/payments': 'unavailable' }),
        ),
    ).toEqual({ outOfScope: ['payments'], unverified: [] });
});

it('keeps every scoped rule when the PR author is unknown', async () => {
    expect(
        await scope(
            [
                rule({ authors: ['alice'] }),
                rule({ id: 'bots', excludedAuthors: ['renovate[bot]'] }),
            ],
            undefined,
        ),
    ).toEqual({ outOfScope: [], unverified: ['payments', 'bots'] });
});

it('asks about teams only for enabled rules that match a changed file', async () => {
    const membership = jest.fn().mockResolvedValue('not-member');
    const result = await scope(
        [
            rule({ authorTeams: ['acme/docs'], includedFiles: ['docs/**'] }),
            rule({ id: 'off', enabled: false, authorTeams: ['acme/off'] }),
            rule({ id: 'web', authorTeams: ['acme/web'] }),
        ],
        'bob',
        membership,
    );
    expect(membership.mock.calls).toEqual([['acme/web', 'bob']]);
    expect(result.outOfScope).toEqual(['web']);
});

it('scopes a Kodus rule through its override, keeping the Kodus wording', async () => {
    const criteria = [
        {
            id: 'kodus-ci-build',
            enabled: true,
            excludedAuthors: ['dependabot[bot]'],
        },
    ];
    expect(
        (
            await scope(
                criteria,
                'dependabot[bot]',
                teams({}),
                files('package.json'),
            )
        ).outOfScope,
    ).toEqual(['kodus-ci-build']);
    expect((await scope(criteria, 'bob')).outOfScope).toEqual([]);
});

it('scopes the migrated team context like any rule', async () => {
    expect(
        (
            await scope(
                [
                    rule({
                        id: 'legacy-risk',
                        name: 'Team context',
                        authors: ['alice'],
                    }),
                ],
                'bob',
            )
        ).outOfScope,
    ).toEqual(['legacy-risk']);
});
