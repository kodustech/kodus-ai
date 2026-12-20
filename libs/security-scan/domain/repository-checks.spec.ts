import {
    SECRET_RULES,
    secretIssues,
    SAMPLE_PATH,
    placeKey,
    visiblePlaces,
    isBroadKey,
} from './repository-checks';

const risk = (path: string, extra: object = {}) => ({
    rule: 'repository-secret',
    severity: 'high' as const,
    path,
    line: 1,
    facts: ['GitHub token'],
    ...extra,
});
const issues = (risks: any[]) =>
    secretIssues([
        { repository: { fullName: 'o/r' }, resources: [], secretRisks: risks },
    ]);

it('lists docs, compose, env schema and benchmark places as development or sample, never dropped', () => {
    const out = issues([
        risk('README.md'),
        risk('docker-compose.runtime.yml'),
        risk('.env.schema'),
        risk('.env.template'),
        risk('scripts/security-benchmark/secret-samples.mjs'),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].key).toBe('secret:repository-secret-sample');
    expect(out[0].severity).toBe('low');
    expect(out[0].title).toBe('Looks like a development or sample value');
    expect(out[0].resources).toHaveLength(5);
    expect(out[0].resources[0].note).toContain('development or sample');
});

it('keeps real code paths real', () => {
    const out = issues([risk('src/app.ts'), risk('libs/readme-parser/x.ts')]);
    expect(out.map((i) => i.key)).toEqual(['secret:repository-secret']);
    expect(out[0].severity).toBe('high');
});

it('keeps the live escalation in a README, and low for an inactive key', () => {
    const key = (state: string) => ({
        key: { connectionId: 'c', environment: 'Prod', state },
        facts: ['AWS access key'],
    });
    expect(issues([risk('README.md', key('active'))])[0]).toMatchObject({
        key: 'secret:repository-secret-live',
        severity: 'critical',
    });
    expect(issues([risk('README.md', key('inactive'))])[0].severity).toBe(
        'low',
    );
});

it('renders an old stored medium place in code as a sample', () => {
    const out = issues([risk('src/app.ts', { severity: 'medium' })]);
    expect(out[0].key).toBe('secret:repository-secret-sample');
});

it('never tells a sample to be revoked at the provider', () => {
    const c = SECRET_RULES['repository-secret-sample'];
    expect(JSON.stringify(c).toLowerCase()).not.toContain('revoke');
    expect(SECRET_RULES['repository-secret'].fix).toContain(
        'Revoke or rotate it at the provider first',
    );
});

it('matches the sample paths the spec names and not look-alikes', () => {
    for (const p of [
        'docs/a.ts',
        'CHANGELOG.md',
        'a/compose.dev.yaml',
        'x.schema',
    ])
        expect(SAMPLE_PATH.test(p)).toBe(true);
    for (const p of ['src/composer.ts', 'src/schema.ts', 'src/config.ts'])
        expect(SAMPLE_PATH.test(p)).toBe(false);
});

describe('accepting a risk per place', () => {
    const three = () =>
        issues([
            risk('a.env', { facts: ['AWS access key'] }),
            risk('b.ts', { facts: ['AWS access key'] }),
        ]);
    const aKey = 'place:secret:repository-secret:a.env#AWS access key';

    it('hides only the accepted place, and a place found later stays visible', () => {
        const found = three();
        expect(found[0].resources.map((r) => r.key)).toContain(aKey);
        const { issues: kept, hidden } = visiblePlaces(found, new Set([aKey]));
        expect(hidden).toBe(1);
        expect(kept[0].resources.map((r) => r.id)).toEqual(['b.ts:1']);
        const later = issues([
            risk('a.env', { facts: ['AWS access key'] }),
            risk('b.ts', { facts: ['AWS access key'] }),
            risk('c.ts', { facts: ['AWS access key'] }),
        ]);
        expect(
            visiblePlaces(later, new Set([aKey])).issues[0].resources.map(
                (r) => r.id,
            ),
        ).toEqual(['b.ts:1', 'c.ts:1']);
    });

    it('drops an issue only when every place is hidden', () => {
        const keys = three()[0].resources.map((r) => r.key!);
        expect(visiblePlaces(three(), new Set(keys))).toEqual({
            issues: [],
            hidden: 2,
        });
    });

    it('a broad key hides nothing and an image key hides its issue', () => {
        const broad = new Set(['secret:repository-secret']);
        // A broad key never reaches the muting set on the server; here it
        // must not match any place key either.
        expect(visiblePlaces(three(), broad).hidden).toBe(0);
        expect(isBroadKey('secret:repository-secret')).toBe(true);
        const image = { key: 'image:node', resources: [{}, {}] };
        expect(visiblePlaces([image], new Set(['image:node']))).toEqual({
            issues: [],
            hidden: 1,
        });
    });

    it('keeps the key through line drift, splits by kind, and bounds a long path', () => {
        const at = (line: number, kind = 'AWS access key') =>
            secretIssues([
                {
                    repository: { fullName: 'o/r' },
                    resources: [],
                    secretRisks: [risk('x.ts', { line, facts: [kind] }) as any],
                },
            ])[0].resources[0].key;
        expect(at(3)).toBe(at(90));
        expect(at(3)).not.toBe(at(3, 'GitHub token'));
        const long = 'd/'.repeat(250) + 'f.ts';
        const key = placeKey('secret', 'repository-secret', long, 'K');
        expect(key.length).toBeLessThanOrEqual(400);
        expect(key).toBe(placeKey('secret', 'repository-secret', long, 'K'));
        expect(key).not.toBe(
            placeKey('secret', 'repository-secret', long + 'x', 'K'),
        );
    });
});
