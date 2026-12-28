import {
    cloudFindingId,
    diffQueues,
    findingNeeds,
    findingTouches,
    fixedSince,
    fixQueue,
    findingFixText,
    findingImpact,
    findingReadiness,
    guardFindingDescription,
    refutedReopenWhen,
} from './fix-queue';
import { findUnconditionalOrders } from './advice-guard';

it('puts every area in one order: severity, then how sure, then area', () => {
    const queue = fixQueue({
        findings: [
            {
                uuid: 'a',
                title: 'IDOR on invoices',
                severity: 'high',
                status: 'open',
                filePath: 'src/invoices.ts',
                owner: '@team-billing',
                evidence: { verified: true },
            },
            {
                uuid: 'b',
                title: 'Fixed one',
                severity: 'critical',
                status: 'resolved',
            },
        ],
        checks: [
            {
                key: 'secret:repository-secret',
                title: 'Credential written in the repository',
                severity: 'critical',
                resources: [{ id: 'src/config.ts:3' }, { id: 'README.md:9' }],
            },
            {
                key: 'image:node',
                title: 'node',
                severity: 'high',
                resources: [],
            },
        ],
        packages: [
            {
                name: 'django',
                version: '4.2.1',
                ecosystem: 'PyPI',
                urgency: 'now',
                advisories: [{ severity: 'high' }],
            },
            {
                name: 'jest',
                version: '1.0.0',
                urgency: 'later',
                advisories: [{ severity: 'low' }],
            },
        ],
        cloud: [
            {
                title: 'Public bucket',
                findings: [{ severity: 'medium' }, { severity: 'high' }],
            },
        ],
    });
    expect(queue.map((i) => [i.area, i.severity, i.sure, i.where])).toEqual([
        ['repository', 'critical', 'checked', 'src/config.ts:3 +1'],
        ['code', 'high', 'confirmed', 'src/invoices.ts'],
        ['repository', 'high', 'checked', undefined],
        ['cloud', 'high', 'checked', undefined],
        ['dependency', 'high', 'reported', undefined],
    ]);
    expect(queue[1].owner).toBe('@team-billing');
    expect(queue[4].key).toBe('package:PyPI:django@4.2.1');
});

it('keeps build-context lines out of Fix first', () => {
    const queue = fixQueue({
        checks: [
            {
                key: 'build-context-name:Dockerfile',
                title: 'Build contexts, not images',
                severity: 'low',
                group: 'context',
                resources: [{ id: 'Dockerfile:1' }],
            },
        ],
    });
    expect(queue).toEqual([]);
});

it('says what the latest scan no longer lists', () => {
    expect(fixedSince(['a', 'b', 'b'], ['b', 'c'])).toEqual(['a']);
});

it('titles an image item by what is wrong with it, never by the bare reference', () => {
    const queue = fixQueue({
        checks: [
            {
                key: 'image:environment',
                title: 'environment',
                severity: 'medium',
                source: 'Not a stage of this Dockerfile: a build context passed in by the build, or an image from Docker Hub.',
                resources: [{ id: 'kit/Dockerfile:98' }],
            },
            {
                key: 'image:node:24-slim',
                title: 'node:24-slim',
                severity: 'medium',
                source: 'Version tag: the publisher can push it again',
                resources: [{ id: 'Dockerfile:1' }],
            },
        ],
    });
    expect(queue.map((i) => i.title)).toEqual([
        'FROM names no stage of this Dockerfile: environment',
        'Base image not pinned to a digest: node:24-slim',
    ]);
});

it('says where the code uses a package with advisories', () => {
    const pkg = (
        name: string,
        reach?: { status: string; file?: string; line?: number },
    ) => ({
        name,
        version: '1.0.0',
        urgency: 'now',
        advisories: [{ severity: 'high' }],
        ...(reach ? { reach } : {}),
    });
    const queue = fixQueue({
        packages: [
            pkg('a', { status: 'called', file: 'b.go', line: 3 }),
            pkg('b', { status: 'imported', file: 'src/x.ts', line: 1 }),
            pkg('c', { status: 'unused' }),
            pkg('d'),
        ],
    });
    expect(queue.map((i) => i.where)).toEqual([
        'Called in b.go:3',
        'Imported in src/x.ts:1',
        'Not imported by the code (it may still run as a tool)',
        undefined,
    ]);
});

const cloudItem = (title: string, ids: string[]) =>
    fixQueue({
        cloud: [
            { title, findings: ids.map((id) => ({ severity: 'high', id })) },
        ],
    })[0];
const yes = () => true;

it('keys a cloud item by the findings it covers, so a retitle is the same item', () => {
    const ids = [
        cloudFindingId('prod', {
            kind: 'exposure',
            title: 'Public bucket',
            resource: 'b1',
        }),
        cloudFindingId('prod', {
            kind: 'exposure',
            title: 'Public bucket',
            resource: 'b2',
        }),
    ];
    const was = cloudItem('Close the public buckets', ids);
    const now = cloudItem('Make buckets private', [...ids].reverse());
    expect(now.key).toBe(was.key);
    const out = diffQueues([was], [now], yes, (id) => ids.includes(id));
    expect([out.new.length, out.fixed.length, out.open.length]).toEqual([
        0, 0, 1,
    ]);
});

it('counts a cloud item fixed only when every finding it covers is gone', () => {
    const was = cloudItem('A', ['x|k|t|r1', 'x|k|t|r2']);
    expect(diffQueues([was], [], yes, (id) => id === 'x|k|t|r2').fixed).toEqual(
        [],
    );
    expect(diffQueues([was], [], yes, () => false).fixed).toEqual([was]);
    // Not comparable (account not read, or capped): never fixed.
    expect(
        diffQueues(
            [was],
            [],
            () => false,
            () => false,
        ).fixed,
    ).toEqual([]);
    // An old report with no finding ids: never fixed.
    const old = fixQueue({
        cloud: [{ title: 'Old', findings: [{ severity: 'high' }] }],
    })[0];
    expect(diffQueues([old], [], yes).fixed).toEqual([]);
});

it('tells new, fixed and still open, and skips what is not comparable', () => {
    const check = (key: string) => ({
        key,
        title: key,
        severity: 'high',
        resources: [],
    });
    const was = fixQueue({
        checks: [check('secret:a'), check('agent:b'), check('secret:c')],
    });
    const now = fixQueue({
        checks: [check('secret:a'), check('agent:d'), check('secret:e')],
    });
    const out = diffQueues(was, now, (i) => i.key.startsWith('secret'));
    expect(out.open.map((i) => i.key)).toEqual(['secret:a']);
    expect(out.new.map((i) => i.key)).toEqual(['secret:e']);
    expect(out.fixed.map((i) => i.key)).toEqual(['secret:c']);
});

it('never queues checks of the development group', () => {
    const queue = fixQueue({
        checks: [
            {
                key: 'container:container-runs-as-root#dev',
                title: 'Development and test files: Container runs as root',
                severity: 'low',
                group: 'dev',
                resources: [{ id: 'docker/Dockerfile.dev:1' }],
            },
            {
                key: 'container:container-runs-as-root',
                title: 'Container runs as root',
                severity: 'medium',
                resources: [{ id: 'Dockerfile:1' }],
            },
        ],
    });
    expect(queue.map((q) => q.key)).toEqual([
        'container:container-runs-as-root',
    ]);
});

it('gives every item its fix text, where to look and, for code, the finding id', () => {
    const queue = fixQueue({
        findings: [
            { uuid: 'u1', title: 'IDOR', severity: 'high', status: 'open' },
        ],
        checks: [
            {
                key: 'secret:x',
                title: 'Credential',
                severity: 'high',
                resources: [{ id: 'a.ts:1' }],
                fix: { text: 'Revoke it at the provider. Then move it out.' },
            },
            { key: 'agent:y', title: 'Agent', severity: 'high', resources: [] },
        ],
        packages: [
            {
                name: 'lodash',
                version: '4.17.0',
                urgency: 'now',
                upgradeTo: '4.17.21',
                advisories: [{ severity: 'high', fixed: '4.17.21' }],
            },
            {
                name: 'abandoned',
                version: '1.0.0',
                urgency: 'now',
                advisories: [{ severity: 'high' }],
            },
            {
                name: 'oldreport',
                version: '1.0.0',
                urgency: 'now',
                advisories: [{ severity: 'high', fixed: '1.0.1' }],
            },
        ],
        cloud: [
            {
                title: 'Make buckets private',
                fix: 'Turn on block public access.',
                findings: [{ severity: 'high' }],
            },
        ],
    });
    const by = (t: string) => queue.find((i) => i.title === t)!;
    // Not checked by the independent read: it shows its open question.
    const idor = queue.find((i) => i.key === 'code:u1')!;
    expect(idor).toMatchObject({
        issueId: 'u1',
        link: { view: 'findings', peek: 'u1' },
        readiness: { tier: 'blocked' },
    });
    expect(idor.title).not.toContain('IDOR');
    expect(idor.fix).toBeUndefined();
    expect(by('Credential')).toMatchObject({
        fix: 'Revoke it at the provider.',
        link: { view: 'infrastructure' },
    });
    expect(by('Agent').fix).toBeUndefined();
    expect(by('lodash@4.17.0')).toMatchObject({
        fix: 'Upgrade to 4.17.21.',
        link: { view: 'dependencies' },
    });
    expect(by('abandoned@1.0.0').fix).toBe(
        'No fixed version is published. Kodus did not check whether the affected code is used. If it is, replace the package or pin another version; if not, accept the risk.',
    );
    expect(by('oldreport@1.0.0').fix).toBeUndefined();
    expect(by('Make buckets private')).toMatchObject({
        fix: 'Turn on block public access.',
        link: { view: 'infrastructure' },
    });
    expect(by('Credential').issueId).toBeUndefined();
});

describe('the confidence of a code finding', () => {
    const code = (uuid: string, evidence?: { verified?: boolean }) => ({
        uuid,
        title: uuid,
        severity: 'high',
        status: 'open',
        ...(evidence ? { evidence } : {}),
    });
    it('is confirmed only when a second read judged it', () => {
        const queue = fixQueue({
            findings: [
                code('unset'),
                code('failed', { verified: false }),
                code('judged', { verified: true }),
            ],
        });
        expect(queue.map((i) => [i.issueId, i.sure])).toEqual([
            ['judged', 'confirmed'],
            ['unset', 'reported'],
            ['failed', 'reported'],
        ]);
    });
    it('keeps an unjudged code finding ahead of a check of the same severity', () => {
        const queue = fixQueue({
            findings: [code('unset')],
            checks: [
                {
                    key: 'cfg',
                    severity: 'high',
                    title: 'cfg',
                    resources: [],
                } as any,
            ],
        });
        expect(queue.map((i) => i.area)).toEqual(['code', 'repository']);
    });
    it('keeps the severity order whatever the confidence', () => {
        const queue = fixQueue({
            findings: [
                { ...code('low-judged', { verified: true }), severity: 'low' },
                { ...code('high-unjudged'), severity: 'high' },
            ],
        });
        expect(queue.map((i) => i.issueId)).toEqual([
            'high-unjudged',
            'low-judged',
        ]);
    });
});

describe('rows for checks, packages and cloud', () => {
    it('gives a check a short fix, the full one, its places and a link with its key', () => {
        const [item] = fixQueue({
            checks: [
                {
                    key: 'agent:workflow-unpinned-action',
                    title: 'CI workflow uses an action that is not pinned',
                    severity: 'high',
                    source: 'A tag can move',
                    resources: [{ id: 'a.yml:3' }, { id: 'b.yml' }],
                    fix: {
                        text: 'Pin each action to a SHA. Add this to .github/dependabot.yml (merge it into updates: if the file exists), so Dependabot opens a pull request when an action releases:\nversion: 2',
                    },
                },
            ],
        });
        expect(item.fix).toBe(
            'Pin each action to a SHA. Add this to .github/dependabot.yml (merge it into updates: if the file exists), so Dependabot opens a pull request when an action releases.',
        );
        expect(item.fullFix).toContain('version: 2');
        expect(item.places).toEqual(['a.yml:3', 'b.yml']);
        expect(item.link).toEqual({
            view: 'infrastructure',
            item: 'agent:workflow-unpinned-action',
        });
    });

    it('links a package by name@version', () => {
        const [item] = fixQueue({
            packages: [
                {
                    name: 'lodash',
                    version: '4.17.20',
                    urgency: 'now',
                    upgradeTo: '4.17.21',
                    advisories: [{ severity: 'high' }],
                },
            ],
        });
        expect(item.link).toEqual({
            view: 'dependencies',
            item: 'lodash@4.17.20',
        });
        expect(item.fix).toBe('Upgrade to 4.17.21.');
    });

    it('lists an account that was not read, high, with its cause', () => {
        const queue = fixQueue({
            unreadAccounts: [
                {
                    name: 'prod',
                    connectionId: 'c1',
                    cause: 'The sign-in expired before AWS answered. Run the scan again.',
                },
            ],
        });
        expect(queue).toHaveLength(1);
        expect(queue[0]).toMatchObject({
            area: 'cloud',
            severity: 'high',
            title: 'Cloud account prod was not read',
            fix: 'The sign-in expired before AWS answered.',
            link: { view: 'infrastructure', item: 'cloud-unread:c1' },
        });
        expect(queue[0].fullFix).toContain('Run the scan again.');
    });
});

it('keeps every place of a check, not five, and the table lines when it has them', () => {
    const resources = Array.from({ length: 30 }, (_, i) => ({
        id: 'f' + i + '.yml:1',
    }));
    const [plain] = fixQueue({
        checks: [{ key: 'agent:x', title: 't', severity: 'high', resources }],
    });
    expect(plain.places).toHaveLength(30);
    const [table] = fixQueue({
        checks: [
            {
                key: 'agent:workflow-unpinned-action',
                title: 't',
                severity: 'high',
                resources,
                promptLines: ['o/a v1 → a.yml:1', 'o/b v2 → b.yml:2'],
                promptHint: 'Never guess a SHA.',
            },
        ],
    });
    expect(table.places).toEqual(['o/a v1 → a.yml:1', 'o/b v2 → b.yml:2']);
    expect(table.promptHint).toBe('Never guess a SHA.');
});

describe('what a code finding needs', () => {
    const path = [
        { file: 'src/a.ts', line: 3, note: 'POST /claims reaches the handler' },
        { file: 'src/b.ts', line: 9, note: 'the id goes to the query' },
        { file: 'src/a.ts', line: 20, note: 'the row is returned' },
    ];

    it('prefers the foothold, then the assumption, then the entry point, never a placeholder', () => {
        expect(
            findingNeeds({
                foothold: 'code already running inside a claim',
                assumption: 'port 9000 is public',
                attackPath: path,
            }),
        ).toBe('Needs: code already running inside a claim');
        expect(
            findingNeeds({
                assumption: 'port 9000 is public',
                attackPath: path,
            }),
        ).toBe('Needs: port 9000 is public');
        expect(findingNeeds({ foothold: ' ', attackPath: path })).toBe(
            'Entry: POST /claims reaches the handler (src/a.ts:3)',
        );
        expect(findingNeeds({ attackPath: [] })).toBeUndefined();
        expect(findingNeeds({})).toBeUndefined();
        expect(findingNeeds(undefined)).toBeUndefined();
    });

    it('cleans and caps a line at 200 characters', () => {
        const line = findingNeeds({ foothold: `x<y>\n${'z'.repeat(500)}` })!;
        expect(line.length).toBeLessThanOrEqual('Needs: '.length + 200);
        expect(line).not.toMatch(/[<>\n]/);
    });

    it('counts the distinct files of the attack path', () => {
        expect(findingTouches({ attackPath: path })).toBe(2);
        expect(findingTouches({ attackPath: [] })).toBeUndefined();
        expect(findingTouches(undefined)).toBeUndefined();
    });

    it('puts the line and the count on the code row of the queue', () => {
        const [row] = fixQueue({
            findings: [
                {
                    uuid: 'a',
                    title: 'IDOR on invoices',
                    severity: 'high',
                    status: 'open',
                    owner: '@team-billing',
                    evidence: {
                        verified: true,
                        foothold: 'an authenticated user of the tenant',
                        attackPath: path,
                    },
                },
            ],
        });
        expect(row).toMatchObject({
            needs: 'Needs: an authenticated user of the tenant',
            touches: 2,
            owner: '@team-billing',
            severity: 'high',
        });
        const [bare] = fixQueue({
            findings: [
                { uuid: 'b', title: 't', severity: 'low', status: 'open' },
            ],
        });
        expect(bare).not.toHaveProperty('needs');
        expect(bare).not.toHaveProperty('touches');
    });
});

it('gives a check row the owner of its first place', () => {
    const [row] = fixQueue({
        checks: [
            {
                key: 'sensitive:credential-file',
                title: 'Credential file committed to the repository',
                severity: 'high',
                resources: [
                    { id: 'infra/prod.tfstate', owner: '@platform' },
                    { id: 'b' },
                ],
            },
        ],
    });
    expect(row.owner).toBe('@platform');
    expect(row.link).toEqual({
        view: 'infrastructure',
        item: 'sensitive:credential-file',
    });
    const [none] = fixQueue({
        checks: [
            {
                key: 'sensitive:credential-file',
                title: 't',
                severity: 'high',
                resources: [{ id: 'a' }],
            },
        ],
    });
    expect(none).not.toHaveProperty('owner');
});

describe('readiness of a code finding', () => {
    const place = {
        vulnerabilityClass: 'injection',
        filePath: 'src/orders.ts',
        startLine: 42,
    };

    it('is proven only from evidence the scan checked itself', () => {
        expect(findingReadiness({ verified: true }, place)).toEqual({
            tier: 'proven',
        });
        expect(
            findingReadiness(
                {
                    verified: false,
                    reproduction: { executed: true, reproduced: true },
                },
                place,
            ).tier,
        ).toBe('proven');
        // A test that ran without reproducing proves nothing.
        expect(
            findingReadiness(
                { reproduction: { executed: true, reproduced: false } },
                place,
            ).tier,
        ).toBe('blocked');
    });

    it('assumes when the check kept it under one stated assumption, and shows it', () => {
        expect(
            findingReadiness(
                {
                    verified: true,
                    assumption: '  The route is public in production. ',
                },
                place,
            ),
        ).toEqual({
            tier: 'assumes',
            assumption: 'The route is public in production.',
        });
    });

    it('is blocked when the evidence is missing, and says only the open question', () => {
        const failed = findingReadiness({ verified: false }, place);
        expect(failed).toEqual({
            tier: 'blocked',
            question:
                'Open question: at src/orders.ts:42, can input run as code or as part of a query (injection)? The independent check could not judge it.',
        });
        // Stored before the check was recorded: never proven.
        expect(findingReadiness(undefined, place).tier).toBe('blocked');
        expect(findingReadiness({ assumption: 'x' }, place).tier).toBe(
            'blocked',
        );
        expect(findingReadiness({}, {}).question).toBe(
            'Open question: at this place, is there a real security issue? The scan holds no independent check of it.',
        );
    });

    it('queues a blocked finding under its open question, without its claim or entry note', () => {
        const [row] = fixQueue({
            findings: [
                {
                    uuid: 'u1',
                    title: 'SQL injection in order search',
                    severity: 'high',
                    status: 'open',
                    filePath: 'src/orders.ts',
                    vulnerabilityClass: 'injection',
                    startLine: 42,
                    evidence: {
                        verified: false,
                        attackPath: [
                            {
                                file: 'src/orders.ts',
                                line: 42,
                                note: 'query string reaches raw SQL',
                            },
                        ],
                    },
                },
            ],
        });
        expect(row.readiness?.tier).toBe('blocked');
        expect(row.title).toBe(
            'Open question: at src/orders.ts:42, can input run as code or as part of a query (injection)? The independent check could not judge it.',
        );
        expect(row.needs).toBeUndefined();
        expect(JSON.stringify(row)).not.toMatch(/SQL injection|raw SQL/);
    });

    it('keeps the title and the assumption of a finding that holds under one', () => {
        const [row] = fixQueue({
            findings: [
                {
                    uuid: 'u2',
                    title: 'Order export skips the owner check',
                    severity: 'high',
                    status: 'open',
                    evidence: { verified: true, assumption: 'Exports are on.' },
                },
            ],
        });
        expect(row.title).toBe('Order export skips the owner check');
        expect(row.readiness).toEqual({
            tier: 'assumes',
            assumption: 'Exports are on.',
        });
    });
});

describe('fix text of a code finding: do no harm', () => {
    const at = { filePath: 'src/keys.ts', startLine: 7 };
    const destructive =
        'Rotate the signing key and delete the old one from the repository.';

    it('keeps a destructive step only for a proven finding', () => {
        expect(findingFixText(destructive, { tier: 'proven' }, at)).toBe(
            destructive,
        );
    });

    it('gives the safe check-first step instead for any other tier', () => {
        const assumes = findingFixText(
            destructive,
            { tier: 'assumes', assumption: 'The key is used in production.' },
            at,
        );
        expect(assumes).toBe(
            'Check first that this holds: The key is used in production. Then change the code at src/keys.ts:7. Leave every step that cannot be undone until it is confirmed.',
        );
        const blocked = findingFixText(
            destructive,
            { tier: 'blocked', question: 'q' },
            at,
        );
        expect(blocked).toMatch(
            /^Check first: read the code at src\/keys.ts:7/,
        );
        for (const text of [assumes, blocked])
            expect(findUnconditionalOrders(text)).toEqual([]);
    });

    it('leaves a fix that orders nothing irreversible as written', () => {
        const fix = 'Use a parameterized query for the search.';
        expect(findingFixText(fix, { tier: 'assumes' }, at)).toBe(fix);
    });

    it('guards only the Fix section of a stored description, and keeps its CWE line', () => {
        const stored =
            'The key is committed.\n\n**Fix**\n' +
            destructive +
            '\n\nCWE-798 · found at 0123456789ab';
        const out = guardFindingDescription(
            stored,
            { tier: 'blocked', question: 'q' },
            at,
        );
        expect(
            out.startsWith('The key is committed.\n\n**Fix**\nCheck first:'),
        ).toBe(true);
        expect(out.endsWith('\n\nCWE-798 · found at 0123456789ab')).toBe(true);
        expect(findUnconditionalOrders(out)).toEqual([]);
        expect(guardFindingDescription(stored, { tier: 'proven' }, at)).toBe(
            stored,
        );
        expect(
            guardFindingDescription('No fix here.', { tier: 'blocked' }),
        ).toBe('No fix here.');
    });
});

describe('a proof from an older version of the code', () => {
    const at = {
        vulnerabilityClass: 'secret_identity',
        filePath: 'src/keys.ts',
        startLine: 7,
    };
    const destructive =
        'Rotate the signing key and delete the old one from the repository.';
    const provenAt = {
        commitSha: 'c1',
        files: [
            { path: 'src/keys.ts', blob: 'b1' },
            { path: 'src/routes.ts', blob: 'r1' },
        ],
    };
    const proven = { verified: true, provenAt };
    const reproduced = {
        verified: true,
        reproduction: { executed: true, reproduced: true },
        provenAt,
    };

    it('stays proven while a later scan saw its files at the same blobs', () => {
        const seenAt = {
            commitSha: 'c2',
            files: [
                { path: 'src/keys.ts', blob: 'b1' },
                { path: 'src/routes.ts', blob: 'r1' },
            ],
        };
        expect(findingReadiness({ ...proven, seenAt }, at)).toEqual({
            tier: 'proven',
        });
        expect(findingFixText(destructive, { tier: 'proven' }, at)).toBe(
            destructive,
        );
    });

    it('asks to check again once a later scan saw one of its files changed, and never orders a destructive step', () => {
        const seenAt = {
            commitSha: 'c2',
            files: [
                { path: 'src/keys.ts', blob: 'b1' },
                { path: 'src/routes.ts', blob: 'r2' },
            ],
        };
        for (const evidence of [proven, reproduced]) {
            const readiness = findingReadiness({ ...evidence, seenAt }, at);
            expect(readiness.tier).toBe('recheck');
            expect(readiness.recheck).toBe(
                'This was proven on an older version of src/keys.ts. The code has changed since, so the proof may no longer hold: check again that the problem is still there before acting on it.',
            );
            const fix = findingFixText(destructive, readiness, at);
            expect(fix).toBe(
                'Check first: the proof is from an older version of the code at src/keys.ts:7. Read the code there now and confirm the problem is still there. Leave every step that cannot be undone until it is confirmed.',
            );
            expect(findUnconditionalOrders(fix)).toEqual([]);
            const description = guardFindingDescription(
                'The key is committed.\n\n**Fix**\n' + destructive,
                readiness,
                at,
            );
            expect(findUnconditionalOrders(description)).toEqual([]);
        }
        // In the queue too: the row keeps its title, with the reason.
        const [row] = fixQueue({
            findings: [
                {
                    uuid: 'i-1',
                    title: 'Signing key committed',
                    severity: 'high',
                    status: 'open',
                    filePath: 'src/keys.ts',
                    startLine: 7,
                    vulnerabilityClass: 'secret_identity',
                    evidence: { ...proven, seenAt },
                },
            ],
        });
        expect(row.title).toBe('Signing key committed');
        expect(row.readiness?.tier).toBe('recheck');
        expect(row.readiness?.recheck).toMatch(/older version of src\/keys.ts/);
    });

    it("keeps today's reading for a finding with no stored code version", () => {
        const changed = {
            commitSha: 'c2',
            files: [{ path: 'src/keys.ts', blob: 'b9' }],
        };
        // No proof stamp: a later sighting cannot make it outdated.
        expect(
            findingReadiness({ verified: true, seenAt: changed }, at),
        ).toEqual({ tier: 'proven' });
        // No sighting since: nothing says the code changed.
        expect(findingReadiness(proven, at)).toEqual({ tier: 'proven' });
        // Never an upgrade: unjudged stays an open question, an assumption
        // stays an assumption, whatever the stamps say.
        expect(findingReadiness({ provenAt, seenAt: changed }, at).tier).toBe(
            'blocked',
        );
        expect(
            findingReadiness(
                {
                    verified: true,
                    assumption: 'The key is used in production.',
                    provenAt,
                    seenAt: provenAt,
                },
                at,
            ).tier,
        ).toBe('assumes');
    });
});

describe('when a refuted finding is worth reading again', () => {
    it('names the place and the evidence that would reopen it, per class', () => {
        expect(
            refutedReopenWhen({
                vulnerabilityClass: 'authz',
                filePath: 'src/admin.ts',
                startLine: 3,
            }),
        ).toBe(
            'Reopen when the code at src/admin.ts:3 changes, or when new evidence shows a caller reaches it without the access check the second check found.',
        );
        expect(refutedReopenWhen({ vulnerabilityClass: 'other' })).toBe(
            'Reopen when the code at this place changes, or when new evidence shows the problem the second check ruled out.',
        );
    });
});

it('cuts a long assumption at a word, and shows it was cut', () => {
    const needs = findingNeeds({
        assumption: 'the gateway forwards the header unchanged '.repeat(10),
    })!;
    expect(needs.length).toBeLessThanOrEqual('Needs: '.length + 200);
    expect(needs).toMatch(/ (the|gateway|forwards|header|unchanged)…$/);
    expect(findingNeeds({ assumption: 'port 9000 is public' })).toBe(
        'Needs: port 9000 is public',
    );
});

describe('what can happen, in one sentence', () => {
    const proven = { tier: 'proven' } as const;

    it('reads the Impact part of a stored description, not the whole report', () => {
        expect(
            findingImpact(
                'Entry: a.py:18. Attacker: a member.\nImpact: any logged-in member can issue refunds for orders of any tenant. Combined with the header it is fraud.\nFix: do not trust it.\n\n**Fix**\nVerify the token.',
                proven,
            ),
        ).toBe(
            'Any logged-in member can issue refunds for orders of any tenant.',
        );
    });

    it('stops before the fix, and does not end at an abbreviation', () => {
        expect(
            findingImpact(
                'Path: x. Impact: a member can read all rows, e.g. emails Fix: check it',
                proven,
            ),
        ).toBe('A member can read all rows, for example emails');
    });

    it('cuts a long one at a clause, else at a word, and shows it was cut', () => {
        const clause = 'one request returns all orders of another tenant';
        expect(
            findingImpact(`Impact: ${clause}; ${'more '.repeat(60)}.`, proven),
        ).toBe('One request returns all orders of another tenant.');
        expect(
            findingImpact(
                `Impact: ${clause} \u2014 and ${'more '.repeat(60)}.`,
                proven,
            ),
        ).toBe('One request returns all orders of another tenant.');
        const cut = findingImpact(`Impact: ${'word '.repeat(80)}.`, proven)!;
        expect(cut.length).toBeLessThanOrEqual(220);
        expect(cut.endsWith('word…')).toBe(true);
    });

    it('says nothing when the report has no such part, or cannot be shown', () => {
        expect(findingImpact('No such part here.', proven)).toBeUndefined();
        expect(
            findingImpact('Impact: rows leak.', { tier: 'blocked' }),
        ).toBeUndefined();
    });
});

it('lists a pinned Node.js version that needs an upgrade, with the step that solves it', () => {
    const [behind, ended] = fixQueue({
        runtimes: [
            {
                version: '24.3.0',
                path: '.nvmrc',
                line: 1,
                securityReleases: 2,
                upgradeTo: '24.9.0',
            },
            {
                version: '18.0.0',
                path: 'Dockerfile',
                securityReleases: 3,
                upgradeTo: '18.20.8',
                endOfLife: '2025-04-30',
            },
        ],
    });
    expect(behind).toMatchObject({
        key: 'runtime:node@24.3.0',
        area: 'dependency',
        severity: 'high',
        title: 'Node.js 24.3.0',
        where: '.nvmrc:1',
        what: '2 security releases came out after this version.',
        fix: 'Upgrade to 24.9.0, the latest of its line.',
    });
    expect(ended).toMatchObject({
        what: 'This Node.js line stopped getting security fixes on 2025-04-30.',
        fix: 'Move to a supported LTS line.',
    });
});
