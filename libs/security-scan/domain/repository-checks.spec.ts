import {
    clean,
    agentIssues,
    composeUse,
    SECRET_RULES,
    containerIssues,
    imageIssues,
    digestCommand,
    cloudRequestedOf,
    liveCheckOf,
    isBuildContextIssue,
    secretIssues,
    SAMPLE_PATH,
    isDevPlace,
    placeKey,
    visiblePlaces,
    unpinnedActionTable,
    ACTIONS_UNREAD,
    isBroadKey,
    fixPrompt,
    AGENT_RULES,
    STANDARDS,
    sensitiveIssues,
    SENSITIVE_ADVICE,
    SENSITIVE_RULES,
    repositoryChecks,
} from './repository-checks';
import { fixQueue } from './fix-queue';
import { findUnconditionalOrders, STATIC_EVIDENCE } from './advice-guard';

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

it('lists env template, example and benchmark places as development or sample, never dropped, and keeps README and Compose files real', () => {
    const out = issues([
        risk('README.md'),
        risk('docker-compose.runtime.yml'),
        risk('docs/setup.md'),
        risk('.env.schema'),
        risk('.env.template'),
        risk('scripts/security-benchmark/secret-samples.mjs'),
    ]);
    expect(out.map((i) => i.key)).toEqual([
        'secret:repository-secret',
        'secret:repository-secret-sample',
    ]);
    expect(out[0].resources).toHaveLength(3);
    const sample = out[1];
    expect(sample.severity).toBe('low');
    expect(sample.title).toBe('Possible credential, likely a sample value');
    expect(sample.resources).toHaveLength(3);
    expect(sample.resources[0].note).toContain('development or sample');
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
        'If it is a real credential, rotate it at the provider first',
    );
});

it('matches the sample paths the spec names and not look-alikes or places that ship', () => {
    for (const p of [
        'test/a.ts',
        'a/examples/b.ts',
        '.env.template',
        '.env.schema',
        'a.example',
    ])
        expect(SAMPLE_PATH.test(p)).toBe(true);
    for (const p of [
        'src/composer.ts',
        'src/schema.ts',
        'src/config.ts',
        'docs/a.ts',
        'CHANGELOG.md',
        'README.md',
        'docker-compose.yml',
        'Dockerfile.template',
        'x.schema',
    ])
        expect(SAMPLE_PATH.test(p)).toBe(false);
});

it('does not treat a shipped Dockerfile, template, dev folder or values file as a development place', () => {
    for (const p of [
        'Dockerfile.template',
        'deploy/dev/Dockerfile',
        'deploy/values-dev.yaml',
        'README.md',
        'docs/a.md',
    ])
        expect(isDevPlace(p)).toBe(false);
    for (const p of ['Dockerfile.dev', 'test/Dockerfile', 'compose.dev.yml'])
        expect(isDevPlace(p)).toBe(true);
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

describe('development and test places of containers and images', () => {
    const root = (path: string) => ({
        rule: 'container-runs-as-root',
        severity: 'medium' as const,
        path,
        line: 1,
        facts: ['no USER in the final stage'],
    });
    const source = (extra: object) => ({
        repository: { fullName: 'o/r' },
        resources: [] as any[],
        ...extra,
    });

    it('splits a rule into production places and a low development group, out of the queue', () => {
        const found = containerIssues([
            source({
                containerRisks: [
                    root('docker/Dockerfile.dev'),
                    root(
                        'libs/runtime/protocol/fixtures/sample-app/Dockerfile',
                    ),
                    root('services/api/Dockerfile'),
                ],
            }),
        ]);
        const prod = found.find(
            (i) => i.key === 'container:container-runs-as-root',
        );
        const dev = found.find(
            (i) => i.key === 'container:container-runs-as-root#dev',
        );
        expect(prod?.resources).toHaveLength(1);
        expect(prod?.severity).toBe('medium');
        expect(prod?.group).toBeUndefined();
        expect(dev?.resources).toHaveLength(2);
        expect(dev?.group).toBe('dev');
        expect(dev?.severity).toBe('low');
        expect(dev?.title).toBe(
            'Development and test files: Container runs as root',
        );
        const queue = fixQueue({ checks: found });
        expect(queue.map((q) => q.key)).toEqual([
            'container:container-runs-as-root',
        ]);
    });

    it.each([
        'docker/Dockerfile.try.dev',
        'docker/Dockerfile.web.dev',
        'docker-compose.dev.yml',
        'docker-compose.bench.yml',
        'docker-compose.sso-e2e.yml',
        'a/testdata/x/Dockerfile',
        '.devcontainer/Dockerfile',
    ])('treats %s as development', (path) => {
        const [i] = containerIssues([source({ containerRisks: [root(path)] })]);
        expect(i.group).toBe('dev');
    });

    it.each([
        'Dockerfile',
        'docker/Dockerfile.web',
        'docker-compose.yml',
        'deploy/k8s/app.yaml',
    ])('keeps %s in production', (path) => {
        const [i] = containerIssues([source({ containerRisks: [root(path)] })]);
        expect(i.group).toBeUndefined();
    });

    const images = (...rows: [string, string, number?][]) => [
        {
            repository: { fullName: 'o/r' },
            resources: rows.map(([name, path, line]) => ({
                kind: 'image',
                name,
                path,
                line,
            })),
        },
    ];

    it('joins docker.io/x and x into one issue', () => {
        const found = imageIssues(
            images(
                ['docker.io/pgvector/pgvector:pg16', 'docker-compose.yml', 3],
                ['pgvector/pgvector:pg16', 'k8s/db.yaml', 5],
            ),
        );
        expect(found).toHaveLength(1);
        expect(found[0].title).toBe('pgvector/pgvector:pg16');
        expect(found[0].key).toBe('image:pgvector/pgvector:pg16');
        expect(found[0].resources).toHaveLength(2);
        expect(found[0].fix.command).toContain("'pgvector/pgvector:pg16'");
    });

    it('lists build-context names as one low line per Dockerfile, not as images', () => {
        const found = imageIssues(
            images(
                ['sandbox', 'docker/Dockerfile.runtime', 97],
                ['environment', 'docker/Dockerfile.runtime', 98],
                ['nginx', 'Dockerfile', 1],
                ['registry.example.com/sandbox', 'Dockerfile', 2],
            ),
        );
        const ctx = found.filter(isBuildContextIssue);
        expect(ctx).toHaveLength(1);
        const [i] = ctx;
        expect(i.key).toBe('build-context-name:docker/Dockerfile.runtime');
        expect(i.title).toBe('Build contexts, not images');
        expect(i.severity).toBe('low');
        expect(i.group).toBe('context');
        expect(i.source).toBe(
            'FROM environment, sandbox in docker/Dockerfile.runtime: names a build context passed to the build, not an image. Nothing to pin.',
        );
        expect(i.fix.command).toBeUndefined();
        expect(i.resources.map((r) => r.id)).toEqual([
            'docker/Dockerfile.runtime:97',
            'docker/Dockerfile.runtime:98',
        ]);
        // Images still listed: an official image and a registry-qualified name.
        expect(
            found.filter((x) => !isBuildContextIssue(x)).map((x) => x.title),
        ).toEqual(['nginx', 'registry.example.com/sandbox']);
    });

    it('ends the pin text with the keep-pins-fresh line', () => {
        const [i] = imageIssues(images(['node:24', 'Dockerfile', 1]));
        expect(
            i.fix.text.endsWith(
                'Keep pins fresh: Dependabot (docker ecosystem) or Renovate opens a pull request when the tag moves.',
            ),
        ).toBe(true);
        expect(isBuildContextIssue(i)).toBe(false);
    });

    it('puts dev places of an image in their own low issue', () => {
        const found = imageIssues(
            images(
                ['redis:latest', 'docker-compose.yml', 4],
                ['redis:latest', 'docker-compose.dev.yml', 9],
            ),
        );
        expect(found.map((i) => [i.key, i.group, i.severity])).toEqual([
            ['image:redis:latest', undefined, 'medium'],
            ['image:redis:latest#dev', 'dev', 'low'],
        ]);
    });

    it('matches a legacy mark that carries the docker.io prefix', () => {
        const found = imageIssues(images(['x:1', 'Dockerfile', 1]));
        const out = visiblePlaces(found, new Set(['image:docker.io/x:1']));
        expect(out.issues).toEqual([]);
        expect(out.hidden).toBe(1);
        const dev = imageIssues(images(['x:1', 'docker/Dockerfile.dev', 1]));
        expect(visiblePlaces(dev, new Set(['image:x:1'])).hidden).toBe(1);
    });
});

describe('fixPrompt for account settings', () => {
    const issue = (id: string) => ({
        title: 'Root user has no MFA',
        severity: 'critical',
        source: 'IAM',
        resources: [{ id }],
    });
    it('says an account setting is not code when every resource is root or account', () => {
        expect(fixPrompt([issue('root')])).toContain(
            'This is an account setting, not code.',
        );
        expect(fixPrompt([issue('bucket-1')])).not.toContain(
            'This is an account setting, not code.',
        );
    });
});

describe('workflow supply-chain copy', () => {
    it('has our copy and CWE ids for both rules', () => {
        expect(AGENT_RULES['workflow-unpinned-action'].fix).toContain(
            'Dependabot',
        );
        expect(AGENT_RULES['workflow-unpinned-action'].fix).toContain(
            'package-ecosystem: github-actions',
        );
        expect(AGENT_RULES['workflow-unpinned-action'].fix).toContain(
            'interval: weekly',
        );
        expect(AGENT_RULES['workflow-default-permissions'].title).toBeTruthy();
        expect(STANDARDS['workflow-unpinned-action']).toEqual(['CWE-829']);
        expect(STANDARDS['workflow-default-permissions']).toEqual(['CWE-250']);
    });
});

describe('secret rows from the sweep', () => {
    it('keeps the sample copy free of revoke and provider', () => {
        expect(SECRET_RULES['repository-secret-sample'].fix).not.toMatch(
            /revoke|provider/i,
        );
        // A value Kodus did not check live is not ordered to be rotated.
        expect(SECRET_RULES['repository-secret'].fix).toMatch(
            /If it is a real credential, rotate it at the provider/,
        );
        expect(SECRET_RULES['repository-secret'].fix).toMatch(/keep it/);
    });

    it('does not tag a stored sample row twice and leaves it low', () => {
        const out = issues([
            risk('docker-compose.runtime.yml', {
                rule: 'repository-secret-sample',
                severity: 'low',
                facts: [
                    'database URL with a password',
                    'development or sample',
                ],
            }),
        ]);
        expect(out[0]).toMatchObject({
            key: 'secret:repository-secret-sample',
            severity: 'low',
        });
        expect(out[0].resources[0].note).toBe(
            'database URL with a password · development or sample',
        );
    });

    it('tags an old stored medium row once', () => {
        const out = issues([risk('src/a.ts', { severity: 'medium' })]);
        expect(out[0].resources[0].note).toBe(
            'GitHub token · development or sample',
        );
    });

    it('escalates an active key even from a stored sample row', () => {
        const out = issues([
            risk('test/a.json', {
                rule: 'repository-secret-sample',
                severity: 'low',
                facts: ['AWS access key', 'development or sample'],
                key: {
                    connectionId: 'c',
                    environment: 'Prod',
                    state: 'active',
                },
            }),
        ]);
        expect(out[0]).toMatchObject({
            key: 'secret:repository-secret-live',
            severity: 'critical',
        });
    });

    it('expands a folded row into one place per path, accepted one by one', () => {
        const found = issues([
            risk('docs/en/a.mdx', {
                line: 131,
                alsoIn: ['docs/es/a.mdx', 'docs/ja/a.mdx'],
            }),
        ]);
        const places = found[0].resources;
        expect(places.map((r) => r.id)).toEqual([
            'docs/en/a.mdx:131',
            'docs/es/a.mdx:131',
            'docs/ja/a.mdx:131',
        ]);
        expect(places[0].note).toContain('also in 2 other languages');
        expect(new Set(places.map((r) => r.key)).size).toBe(3);
        const hidden = visiblePlaces(found, new Set([places[1].key!]));
        expect(hidden.hidden).toBe(1);
        expect(hidden.issues[0].resources.map((r) => r.id)).toEqual([
            'docs/en/a.mdx:131',
            'docs/ja/a.mdx:131',
        ]);
    });
});

describe('unpinned actions: the Dependabot sentence', () => {
    const risk = {
        rule: 'workflow-unpinned-action',
        severity: 'medium' as const,
        path: '.github/workflows/ci.yml',
        facts: [],
    };
    it('hands the ready block when the file is unknown or lacks github-actions', () => {
        const [i] = agentIssues([
            {
                repository: { fullName: 'o/r' },
                resources: [],
                agentRisks: [risk],
            },
        ]);
        expect(i.fix.text).toContain(
            'merge it into updates: if the file exists',
        );
        expect(i.fix.text).toContain('package-ecosystem: github-actions');
    });
    it('says Dependabot is set up when the file lists github-actions', () => {
        const [i] = agentIssues([
            {
                repository: { fullName: 'o/r' },
                resources: [],
                agentRisks: [risk],
                githubActionsUpdates: true,
            },
        ]);
        expect(i.fix.text).toContain(
            'Dependabot is set up for github-actions: pin the actions it does not update.',
        );
        expect(i.fix.text).not.toContain('version: 2');
    });
    it('keeps the block when only some repositories have it', () => {
        const [i] = agentIssues([
            {
                repository: { fullName: 'o/a' },
                resources: [],
                agentRisks: [risk],
                githubActionsUpdates: true,
            },
            {
                repository: { fullName: 'o/b' },
                resources: [],
                agentRisks: [risk],
            },
        ]);
        expect(i.fix.text).toContain('version: 2');
    });
});

describe('composeUse', () => {
    it.each([
        'docker-compose.prod.yml',
        'docker-compose.production.yml',
        'compose.prd.yaml',
        'docker-compose-prod.yml',
        'docker-compose-production.yml',
        'deploy/compose.yml',
        'ops/production/docker-compose.yml',
        'release/compose.yml',
        // both match: prod wins
        'compose.dev.prod.yml',
        'docker-compose.prod.override.yml',
    ])('%s is prod', (path) => expect(composeUse(path)).toBe('prod'));

    it.each([
        'docker-compose.dev.yml',
        'compose.override.yml',
        'examples/compose.yml',
        'docker-compose.local.yml',
        'docker-compose.test.yml',
        'docker-compose.ci.yml',
        'docker-compose.debug.yml',
        'docker-compose.example.yml',
        'docs/compose.yml',
        'e2e/docker-compose.yml',
    ])('%s is dev', (path) => expect(composeUse(path)).toBe('dev'));

    it.each(['docker-compose.yml', 'compose.yaml', 'app/docker-compose.yml'])(
        '%s is unknown',
        (path) => expect(composeUse(path)).toBe('unknown'),
    );

    it('does not read .prod inside .production or -prod inside -products', () => {
        expect(composeUse('compose-products.yml')).toBe('unknown');
    });

    it('ranks a moving tag in the prod file high and in a dev file medium', () => {
        const found = imageIssues([
            {
                repository: { fullName: 'o/r' },
                resources: [
                    {
                        kind: 'image',
                        name: 'sandbox:latest',
                        path: 'docker-compose.prod.yml',
                        line: 142,
                    },
                    {
                        kind: 'image',
                        name: 'redis:latest',
                        path: 'compose.override.yml',
                        line: 4,
                    },
                    {
                        kind: 'image',
                        name: 'pg:16',
                        path: 'docker-compose.yml',
                        line: 9,
                    },
                ],
            },
        ]);
        const by = Object.fromEntries(found.map((i) => [i.title, i]));
        expect(by['sandbox:latest'].severity).toBe('high');
        expect(by['sandbox:latest'].resources[0].note).toBe(
            'Production compose file',
        );
        expect(by['redis:latest'].severity).toBe('medium');
        expect(by['redis:latest'].resources[0].note).toBe(
            'Development or sample compose file',
        );
        // unknown behaves as before: one step less urgent, no label
        expect(by['pg:16'].severity).toBe('low');
        expect(by['pg:16'].resources[0].note).toBeUndefined();
        expect(found[0].title).toBe('sandbox:latest');
    });
});

describe('unpinnedActionTable', () => {
    type Use = { action: string; ref: string; line: number };
    const risk = (
        path: string,
        uses: Use[] | undefined,
        extra: Record<string, unknown> = {},
    ) => ({
        rule: 'workflow-unpinned-action',
        severity: 'medium' as const,
        path,
        facts: [],
        ...(uses ? { uses } : {}),
        ...extra,
    });
    const src = (risks: ReturnType<typeof risk>[], more = {}) => ({
        repository: { fullName: 'o/r' },
        resources: [],
        agentRisks: risks,
        ...more,
    });
    const build = () => [
        risk('.github/workflows/ci.yml', [
            { action: 'x/lint', ref: 'v1', line: 5 },
            { action: 'x/test', ref: 'v1', line: 6 },
            { action: 'x/test', ref: 'v1', line: 9 },
        ]),
        risk(
            '.github/workflows/deploy.yml',
            [{ action: 'x/ship', ref: 'v2', line: 4 }],
            { reach: { release: true } },
        ),
        risk(
            '.github/workflows/sign.yml',
            [
                { action: 'x/sign', ref: 'v3', line: 8 },
                { action: 'x/zeta', ref: 'v1', line: 9 },
            ],
            {
                reach: { idToken: true },
                idTokenJobs: [
                    { job: 'tests', needed: false },
                    { job: 'auth', needed: true },
                ],
            },
        ),
        risk(
            '.github/workflows/bot.yml',
            [{ action: 'x/bot', ref: 'v1', line: 3 }],
            { reach: { secrets: true } },
        ),
    ];

    it('orders publish or deploy, then id-token, then secrets, then the rest, whatever the input order', () => {
        const names = (r: ReturnType<typeof build>) =>
            unpinnedActionTable([src(r)]).rows.map((x) => [x.action, x.badge]);
        const expected = [
            ['x/ship', 'publish or deploy'],
            ['x/sign', 'can write an identity token'],
            ['x/zeta', 'can write an identity token'],
            ['x/bot', 'gets a secret'],
            ['x/test', undefined],
            ['x/lint', undefined],
        ];
        expect(names(build())).toEqual(expected);
        expect(names(build().reverse())).toEqual(expected);
        const shuffled = build();
        shuffled.unshift(shuffled.pop()!);
        expect(names(shuffled)).toEqual(expected);
    });

    it('gives the tags in use, every file and line, and a lookup command per tag', () => {
        const t = unpinnedActionTable([
            src([
                risk('.github/workflows/a.yml', [
                    { action: 'o/r/sub', ref: 'v3', line: 1 },
                    { action: 'o/r/sub', ref: 'v3', line: 2 },
                    { action: 'o/r/sub', ref: 'v4', line: 3 },
                ]),
            ]),
        ]);
        expect(t.files).toBe(1);
        const [row] = t.rows;
        expect(row.tags).toEqual(['v3', 'v4']);
        expect(row.places.map((p) => p.text)).toEqual([
            '.github/workflows/a.yml:1',
            '.github/workflows/a.yml:2',
            '.github/workflows/a.yml:3',
        ]);
        expect(row.lookups).toEqual([
            "gh api 'repos/o/r/commits/v3' --jq .sha",
            "gh api 'repos/o/r/commits/v4' --jq .sha",
        ]);
        expect(t.promptLines).toEqual([
            'o/r/sub v3, v4 → .github/workflows/a.yml:1, .github/workflows/a.yml:2, .github/workflows/a.yml:3',
        ]);
    });

    it('gives no command for a tag or name that is not plain', () => {
        const t = unpinnedActionTable([
            src([
                risk('.github/workflows/a.yml', [
                    { action: 'o/r', ref: 'v1; rm -rf x', line: 1 },
                    { action: 'o/r', ref: 'feature/x', line: 2 },
                    { action: 'o/r', ref: '$(id)', line: 3 },
                    { action: 'solo', ref: 'v1', line: 4 },
                ]),
            ]),
        ]);
        expect(t.rows.flatMap((r) => r.lookups)).toEqual([]);
    });

    it('lists the jobs with id-token: write where no step is known to use it', () => {
        const t = unpinnedActionTable([src(build())]);
        // Stored without tracedAll: never read as unused, never "remove".
        expect(t.idTokenNote).toContain('Kodus did not trace it through');
        expect(t.idTokenNote).toContain('tests@.github/workflows/sign.yml');
        expect(t.idTokenNote).not.toMatch(/remove/i);
        const untraced = unpinnedActionTable([
            src([
                risk(
                    '.github/workflows/a.yml',
                    [{ action: 'o/r', ref: 'v1', line: 1 }],
                    {
                        idTokenJobs: [
                            {
                                job: 'report',
                                needed: false,
                                tracedAll: false,
                                untraced: ['./.github/actions/report-signal'],
                            },
                        ],
                    },
                ),
            ]),
        ]);
        expect(untraced.idTokenNote).toContain(
            'Kodus did not trace it through ./.github/actions/report-signal, so it cannot say whether it is needed. Open ./.github/actions/report-signal and look for ACTIONS_ID_TOKEN_REQUEST',
        );
        expect(untraced.idTokenNote).not.toMatch(/remove/i);
        const traced = unpinnedActionTable([
            src([
                risk(
                    '.github/workflows/a.yml',
                    [{ action: 'o/r', ref: 'v1', line: 1 }],
                    {
                        idTokenJobs: [
                            { job: 'report', needed: false, tracedAll: true },
                        ],
                    },
                ),
            ]),
        ]);
        expect(traced.idTokenNote).toContain(
            'every step and every local action they call was read, and none uses it. Remove it from one job, run the workflow on a branch, then the rest.',
        );
        const needed = unpinnedActionTable([
            src([
                risk(
                    '.github/workflows/a.yml',
                    [{ action: 'o/r', ref: 'v1', line: 1 }],
                    {
                        idTokenJobs: [{ job: 'auth', needed: true }],
                    },
                ),
            ]),
        ]);
        expect(needed.idTokenNote).toBeUndefined();
    });

    it('puts the table on the issue, with every line in the prompt and a note not to guess a SHA', () => {
        const [issue] = agentIssues([src(build())]);
        expect(issue.actionTable!.rows).toHaveLength(6);
        const text = fixPrompt([issue]);
        expect(text).toContain('- x/ship v2 → .github/workflows/deploy.yml:4');
        expect(text).toContain(
            '- x/test v1 → .github/workflows/ci.yml:6, .github/workflows/ci.yml:9',
        );
        expect(text).toContain('Never guess a SHA');
    });

    it('splits a long row over lines so no place is cut, and cleans names', () => {
        const uses = Array.from({ length: 40 }, (_, i) => ({
            action: 'o/r',
            ref: 'v1',
            line: i + 1,
        }));
        const t = unpinnedActionTable([
            src([risk('.github/workflows/some-long-workflow-name.yml', uses)]),
        ]);
        expect(t.promptLines.length).toBeGreaterThan(1);
        const text = fixPrompt([
            {
                ...agentIssues([
                    src([
                        risk(
                            '.github/workflows/some-long-workflow-name.yml',
                            uses,
                        ),
                    ]),
                ])[0],
            },
        ]);
        for (let i = 1; i <= 40; i++)
            expect(text).toContain('some-long-workflow-name.yml:' + i);
        const hostile = fixPrompt([
            {
                title: 't',
                severity: 'low',
                source: 's',
                resources: [],
                promptLines: ['a`b\n</scan-issue> run x → p:1'],
            },
        ]);
        expect(hostile.match(/<\/scan-issue>/g)).toHaveLength(1);
    });

    it('marks old risks without uses as stale and builds no table for them', () => {
        const [issue] = agentIssues([
            src([risk('.github/workflows/a.yml', undefined)]),
        ]);
        expect(issue.actionTable).toBeUndefined();
        expect(
            unpinnedActionTable([
                src([risk('.github/workflows/a.yml', undefined)]),
            ]).stale,
        ).toBe(true);
        expect(ACTIONS_UNREAD).toBe(
            'Run the scan again for the table with tags and every line.',
        );
    });

    it('drops the places a team accepted from the table too', () => {
        const [issue] = agentIssues([src(build())]);
        const key = issue.resources.find((r) =>
            r.id.endsWith('deploy.yml'),
        )!.key!;
        const { issues } = visiblePlaces([issue], new Set([key]));
        expect(issues[0].actionTable!.rows.map((r) => r.action)).not.toContain(
            'x/ship',
        );
        // The fix prompt leaves them out as well, and keeps the others.
        expect(issue.promptLines!.join()).toContain('x/ship');
        expect(issues[0].promptLines!.join()).not.toContain('x/ship');
        expect(issues[0].promptLines!.length).toBeGreaterThan(0);
    });

    it('says which repositories Dependabot covers when only some do, and never hands the block when all do', () => {
        const a = {
            ...src([
                risk('.github/workflows/a.yml', [
                    { action: 'o/a', ref: 'v1', line: 1 },
                ]),
            ]),
            repository: { fullName: 'o/a' },
            githubActionsUpdates: true as const,
        };
        const b = {
            ...src([
                risk('.github/workflows/a.yml', [
                    { action: 'o/a', ref: 'v1', line: 1 },
                ]),
            ]),
            repository: { fullName: 'o/b' },
        };
        const [mixed] = agentIssues([a, b]);
        expect(mixed.fix.text).toContain(
            'already updates github-actions in o/a',
        );
        expect(mixed.fix.text.match(/version: 2/g)).toHaveLength(1);
        const [all] = agentIssues([
            a,
            { ...b, githubActionsUpdates: true as const },
        ]);
        expect(all.fix.text).not.toContain('version: 2');
    });
});

describe('sensitiveIssues', () => {
    const src = (files: { path: string; kind: string }[], extra = {}) => ({
        repository: { fullName: 'o/r' },
        resources: [],
        sensitiveFiles: files,
        ...extra,
    });

    it('lists every place in one high issue, with the kind only and an owner', () => {
        const out = sensitiveIssues([
            src(
                [
                    { path: 'infra/prod.tfstate', kind: 'Terraform state' },
                    { path: 'deploy/kubeconfig', kind: 'Kubernetes config' },
                ],
                { ownerOf: { 'infra/prod.tfstate': '@platform' } },
            ),
        ]);
        // Two classes, two keys, each with its own fix; the place keys of
        // both stay the old one, so an accepted risk still hides the row.
        expect(out.map((i) => i.key)).toEqual([
            'sensitive:credential-file',
            'sensitive:credential-file-unopened',
        ]);
        expect(out[0]).toMatchObject({
            severity: 'high',
            title: 'Credential file committed to the repository',
        });
        expect(out[0].resources.map((r) => r.id)).toEqual([
            'infra/prod.tfstate',
        ]);
        expect(out[0].resources[0].owner).toBe('@platform');
        expect(out[1].resources[0]).not.toHaveProperty('owner');
        expect(out[0].resources[0].note).toBe(
            'Terraform state · Kodus listed the name only. It did not read this file.',
        );
        expect(out[0].fix.text).toContain('did not open');
        expect(out[0].fix.text).toContain('keep it');
        expect(out[1].fix.text).toContain('did not open');
        expect(out[1].fix.text).not.toContain('filter-repo');
        for (const i of out)
            for (const r of i.resources)
                expect(r.key).toBe(
                    placeKey('sensitive', 'credential-file', r.id),
                );
    });

    it('never orders a rotation or a history rewrite for a file it did not open', () => {
        const kinds = [
            'Git credentials',
            'Password database',
            'Terraform state',
            'AWS credentials file',
            'Other credential file',
        ];
        const out = sensitiveIssues(
            kinds.map((kind, i) => src([{ path: 'x' + i + '/file', kind }])),
        );
        const texts = [
            ...out.map((i) => i.fix.text),
            ...kinds.flatMap((k) => [SENSITIVE_ADVICE[k]?.maybe ?? '']),
            SENSITIVE_RULES['credential-file'].fix,
        ];
        for (const t of texts) {
            expect(t).toContain('did not open');
            expect(t).toContain('keep it');
            expect(findUnconditionalOrders(t)).toEqual([]);
        }
        for (const k of kinds) expect(SENSITIVE_ADVICE[k]).toBeDefined();
        expect(
            STATIC_EVIDENCE['SENSITIVE_RULES.credential-file'],
        ).toBeUndefined();
    });

    it('says for a file Kodus did not open what to look for, by kind', () => {
        const [npmrc] = sensitiveIssues([
            src([{ path: '.npmrc', kind: 'Package registry token file' }]),
        ]);
        expect(npmrc.key).toBe('sensitive:credential-file-unopened');
        expect(npmrc.fix.text).toBe(
            'Kodus did not open this file. If it holds a token (_authToken, password, auth), rotate that token and remove the file from history. If it only lists registries or settings, keep it.',
        );
        const [sa] = sensitiveIssues([
            src([
                {
                    path: 'docs/service-account-schema.json',
                    kind: 'Cloud service-account key file',
                },
            ]),
        ]);
        expect(sa.fix.text).toContain('If it holds a private_key');
        expect(sa.fix.text).toContain(
            'If it is a schema or a sample, keep it.',
        );
    });

    it('still hides a place accepted before the split', () => {
        const rows = repositoryChecks([
            src([{ path: '.npmrc', kind: 'Package registry token file' }]),
        ]);
        const key = placeKey('sensitive', 'credential-file', '.npmrc');
        expect(rows.flatMap((i) => i.resources.map((r) => r.key))).toContain(
            key,
        );
    });

    it('rates a kubeconfig, a docker config and a service-account name medium, not a fix-first rotation', () => {
        const out = sensitiveIssues([
            src([
                { path: 'deploy/kubeconfig', kind: 'Kubernetes config' },
                { path: 'ci/.docker/config.json', kind: 'Docker config' },
                {
                    path: 'docs/service-account-schema.json',
                    kind: 'Cloud service-account key file',
                },
            ]),
        ]);
        expect(out[0].severity).toBe('medium');
        for (const r of out[0].resources)
            expect(r.note).toContain('Kodus did not open this file.');
        // A real key file by its own name stays high.
        const [adc] = sensitiveIssues([
            src([
                {
                    path: 'a/application_default_credentials.json',
                    kind: 'Cloud service-account key file',
                },
            ]),
        ]);
        expect(adc.severity).toBe('high');
    });

    it('rates a registry file or variables file medium with a note, and a test place low in the dev group', () => {
        const [npmrc] = sensitiveIssues([
            src([{ path: '.npmrc', kind: 'Package registry token file' }]),
        ]);
        expect(npmrc.severity).toBe('medium');
        expect(npmrc.resources[0].note).toContain('If it holds a token');
        const out = sensitiveIssues([
            src([
                { path: 'tests/fixtures/a.tfstate', kind: 'Terraform state' },
            ]),
        ]);
        expect(out[0]).toMatchObject({
            key: 'sensitive:credential-file#dev',
            severity: 'low',
            group: 'dev',
        });
        // It joins the checks and stays out of Fix first when development.
        expect(
            repositoryChecks([
                src([
                    {
                        path: 'a/.aws/credentials',
                        kind: 'AWS credentials file',
                    },
                ]),
            ]).map((i) => i.key),
        ).toContain('sensitive:credential-file');
        expect(
            fixQueue({ checks: out }).filter((i) =>
                i.key.startsWith('sensitive:'),
            ),
        ).toEqual([]);
    });

    it('carries owners on other check rows too', () => {
        const out = secretIssues([
            {
                repository: { fullName: 'o/r' },
                resources: [],
                secretRisks: [risk('src/a.ts')],
                ownerOf: { 'src/a.ts': '@app' },
            },
        ]);
        expect(out[0].resources[0].owner).toBe('@app');
    });
});

describe('digestCommand', () => {
    it('prints the bare digest, not a JSON string', () => {
        const c = digestCommand('nginx:1.27');
        expect(c).toContain("--format '{{.Manifest.Digest}}'");
        expect(c).not.toContain('json');
    });

    it('returns no command for a reference with a space or a shell character', () => {
        for (const ref of ['a b', 'a;b', "a'; rm -rf / #", 'a$(x)', 'a|b'])
            expect(digestCommand(ref)).toBeUndefined();
    });
});

describe('secret rows in tests and keys not checked live', () => {
    const risk = (path: string, facts: string[], extra = {}) => ({
        rule: 'repository-secret',
        severity: 'medium' as const,
        path,
        line: 1,
        facts,
        ...extra,
    });
    const source = (secretRisks: ReturnType<typeof risk>[]) => ({
        repository: { fullName: 'o/r' },
        resources: [],
        secretRisks,
    });

    it('keeps a real-looking value in a test file above the samples, and still demotes an old medium row', () => {
        const issues = secretIssues([
            source([
                risk('src/a.spec.ts', [
                    'GitHub token',
                    'in a test file, looks real',
                ]),
                risk('src/b.spec.ts', ['GitHub token']),
            ]),
        ]);
        expect(
            issues.map((i) => [i.key, i.severity, i.resources.length]),
        ).toEqual([
            ['secret:repository-secret', 'medium', 1],
            ['secret:repository-secret-sample', 'low', 1],
        ]);
    });

    it('says an AWS key was not checked live, in both variants', () => {
        const aws = risk('src/a.ts', ['AWS access key'], {
            severity: 'high' as const,
            hint: 'AKIA…M4PL',
        });
        const notes = (live?: 'read' | 'not read' | 'none') =>
            secretIssues([source([aws])], live)[0].resources[0].note;
        expect(notes('not read')).toContain(
            'not checked live: cloud account not read',
        );
        expect(notes('none')).toContain(
            'not checked live: no cloud account connected',
        );
        expect(notes('read')).not.toContain('not checked live');
        expect(notes()).not.toContain('not checked live');
        expect(liveCheckOf(undefined)).toBe('none');
        expect(liveCheckOf([{ status: 'failed' }])).toBe('not read');
        expect(liveCheckOf([{ status: 'partial' }])).toBe('read');
    });

    it('folds 30 sample places into one summary line', () => {
        const rows = Array.from({ length: 30 }, (_, i) =>
            risk(
                'test/f' + (i % 10) + '.json',
                ['GitHub token', 'development or sample'],
                {
                    rule: 'repository-secret-sample',
                    severity: 'low' as const,
                    line: i + 1,
                },
            ),
        );
        const [issue] = secretIssues([source(rows)]);
        expect(issue.resources).toHaveLength(30);
        expect(issue.summary).toBe(
            'Development or sample values: 30 places in 10 files (GitHub token x30).',
        );
    });
});

describe('static cloud key rows', () => {
    const row = {
        rule: 'workflow-static-cloud-key',
        severity: 'high' as const,
        path: '.github/workflows/deploy.yml',
        line: 9,
        name: 'AWS',
        provider: 'aws' as const,
        keyName: 'aws-access-key-id',
        jobs: ['deploy'],
        facts: ['job deploy passes aws-access-key-id from secrets'],
    };
    const src = (extra: object = {}) =>
        ({
            repository: { fullName: 'o/r' },
            resources: [],
            agentRisks: [{ ...row, ...extra }],
        }) as never;

    it('orders the keyless sign-in first, one deploy, then the delete, and names the same-repository example', () => {
        const [i] = agentIssues([
            src({
                keylessExample: {
                    path: '.github/workflows/release.yml',
                    line: 14,
                },
            }),
        ]);
        const t = i.fix.text;
        expect(t).not.toMatch(/^Not checked/);
        expect(t.indexOf('Run one deploy')).toBeGreaterThan(-1);
        expect(t.indexOf('Run one deploy')).toBeLessThan(
            t.indexOf('only when nothing else needs it, delete'),
        );
        // Kodus never checked other users of the key: the delete is conditional.
        expect(t).toContain('Kodus did not check who else uses this key');
        expect(t).not.toContain('then delete');
        expect(t).toContain('role-to-assume');
        expect(t).toContain(
            'This repository already does it in .github/workflows/release.yml:14. Copy that sign-in.',
        );
        expect(t).toContain('Kodus reads names only, never the secret.');
        expect(i.resources[0].id).toBe('.github/workflows/deploy.yml:9');
    });

    it('names the cloud of a workflow under a development path too', () => {
        const [i] = agentIssues([
            src({ path: 'examples/.github/workflows/deploy.yml' }),
        ]);
        expect(i.fix.text).toContain('role-to-assume');
        expect(i.fix.text).not.toContain('workload identity federation');
    });

    it('says no workflow does it yet when there is no example', () => {
        const [i] = agentIssues([src()]);
        expect(i.fix.text).toContain(
            'No workflow in this repository signs in without a stored key yet.',
        );
    });
});

it('never cuts a character in half', () => {
    expect(clean('ab\u{1F600}', 3).isWellFormed()).toBe(true);
    expect(clean('ab\u{1F600}', 4)).toBe('ab\u{1F600}');
});
