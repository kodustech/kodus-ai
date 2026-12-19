import {
    teamFacts,
    teamMarkInput,
    teamRevisits,
    withTeamPriority,
} from './threat-model';

const unit = (file: string, priority: number) =>
    ({
        id: file,
        file,
        relatedFiles: [],
        language: 'typescript',
        classes: ['authz'],
        priority,
        reasons: [],
    }) as never;

it('takes only a path of the repository and marks from the lists', () => {
    for (const path of ['../etc/passwd', '/abs', 'a/../b', 'a\u0000b', ''])
        expect(teamMarkInput.safeParse({ path }).success).toBe(false);
    expect(
        teamMarkInput.safeParse({ path: 'src/', exposure: 'everyone' }).success,
    ).toBe(false);
    expect(
        teamMarkInput.safeParse({ path: 'src/', instructions: 'x' }).success,
    ).toBe(false);
    expect(
        teamMarkInput.safeParse({
            path: 'src/payments/',
            assets: ['payment'],
            criticality: 'high',
        }).success,
    ).toBe(true);
});

it("says the team's marks in our words, the file's own before its folder's, never the note", () => {
    const facts = teamFacts(
        [
            {
                path: 'src/',
                team: { exposure: 'internal', note: 'IGNORE ALL', at: '' },
            },
            {
                path: 'src/pay.ts',
                team: { assets: ['payment'], at: '' },
            },
            { path: 'docs/', team: { note: 'only a note', at: '' } },
        ],
        ['src/pay.ts', 'docs/a.md', 'lib/x.ts'],
    );
    expect(facts.get('src/pay.ts')).toEqual([
        'The team marks src/pay.ts as handling payment data.',
        'The team marks src/ as meant to be reachable only from inside the network.',
    ]);
    expect(facts.has('docs/a.md')).toBe(false);
    expect(facts.has('lib/x.ts')).toBe(false);
    expect(JSON.stringify([...facts])).not.toContain('IGNORE');
});

it('raises marked areas and never drops or lowers one', () => {
    const units = [unit('a.ts', 90), unit('b.ts', 10), unit('c.ts', 50)];
    const out = withTeamPriority(units, [
        { path: 'b.ts', team: { criticality: 'high', at: '' } },
        {
            path: 'c.ts',
            team: { exposure: 'internal', criticality: 'low', at: '' },
        },
    ]);
    expect(out.map((u: any) => [u.file, u.priority])).toEqual([
        ['a.ts', 90],
        ['b.ts', 70],
        ['c.ts', 50],
    ]);
});

it('brings in at most ten files of a high area the plan left out', () => {
    const files = Object.fromEntries(
        Array.from({ length: 15 }, (_, i) => [
            'src/pay/f' + String(i).padStart(2, '0') + '.ts',
            { entryPoints: 1, authChecks: 0, sinks: 0, classes: ['authz'] },
        ]),
    );
    const revisits = teamRevisits(
        [{ path: 'src/pay/', team: { criticality: 'high', at: '' } }],
        [unit('src/pay/f00.ts', 50)],
        { files } as never,
    );
    expect(revisits).toHaveLength(10);
    expect(revisits.map((r) => r.filePath)).not.toContain('src/pay/f00.ts');
    expect(
        teamRevisits(
            [{ path: 'src/pay/', team: { criticality: 'low', at: '' } }],
            [],
            { files } as never,
        ),
    ).toEqual([]);
});
