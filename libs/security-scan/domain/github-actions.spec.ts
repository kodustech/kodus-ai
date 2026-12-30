import {
    advisoryDetail,
    packageAlerts,
    upgradePrompt,
} from './advisory-details';
import { inventory } from './application-report';
import { actionAffected, workflowActions } from './github-actions';
import { publishedAdvisories } from './npm-advisories';

const SHA = 'a'.repeat(40);
const WORKFLOW = '.github/workflows/ci.yml';
const repository = {
    id: 'repo',
    platform: 'GITHUB',
    host: 'github.com',
    fullName: 'example/demo',
    revision: 'sha',
};
/** An advisory for one action, shaped as OSV publishes them. */
const advisory = (affected: object, more: object = {}) => ({
    id: 'GHSA-aaaa-bbbb-cccc',
    summary: 'publisher text',
    database_specific: { severity: 'HIGH' },
    affected: [
        {
            package: { name: 'acme/build', ecosystem: 'GitHub Actions' },
            ...affected,
        },
    ],
    ...more,
});
const range = (...events: object[]) => ({
    ranges: [{ type: 'ECOSYSTEM', events }],
});

describe('the actions a workflow uses', () => {
    it('reads the version from the tag, or from the comment beside a commit', () => {
        const body = [
            'jobs:',
            '  build:',
            '    steps:',
            '      - uses: acme/build@v4.1.7',
            '      - name: scan',
            "        uses: 'acme/scan/upload@v3' # latest",
            `      - uses: acme/pinned@${SHA} # v2.0.1`,
            '      - uses: ./.github/actions/local',
            '      - uses: docker://alpine:3',
        ].join('\r\n');
        expect(workflowActions(WORKFLOW, body)).toEqual({
            actions: [
                {
                    name: 'acme/build',
                    version: '4.1.7',
                    path: WORKFLOW,
                    line: 4,
                },
                { name: 'acme/scan', version: '3', path: WORKFLOW, line: 6 },
                {
                    name: 'acme/pinned',
                    version: '2.0.1',
                    path: WORKFLOW,
                    line: 7,
                },
            ],
            unchecked: [],
        });
    });

    it('counts what names no version, and never lists the owner’s own', () => {
        const body = [
            '      - uses: acme/a@main',
            `      - uses: acme/b@${SHA}`,
            `      - uses: acme/c@${SHA} # v4`,
            '      - uses: Example/private@v1.0.0',
        ].join('\n');
        expect(workflowActions(WORKFLOW, body, 'example')).toEqual({
            actions: [],
            unchecked: ['acme/a', 'acme/b', 'acme/c', 'example/private'],
        });
    });

    it('does not read a uses: line inside a script', () => {
        const body = [
            '      - run: |',
            '          cat <<EOF',
            '          - uses: acme/build@v1.0.0',
            '      - uses: acme/real@v1.0.0',
        ].join('\n');
        expect(workflowActions(WORKFLOW, body).actions).toEqual([
            expect.objectContaining({ name: 'acme/real' }),
        ]);
    });
});

describe('whether an advisory covers an action', () => {
    const minor = advisory(range({ introduced: '4.0.0' }, { fixed: '4.1.3' }));
    const major = advisory(range({ introduced: '0' }, { fixed: '46.0.1' }));
    // The end of the range is only in the last known affected range.
    const open = advisory({
        ...range({ introduced: '2.26.11' }),
        database_specific: { last_known_affected_version_range: '< 3.0.0' },
    });
    const listed = advisory({ versions: ['1', '0.69.4'] });
    it.each([
        ['an affected release', minor, '4.1.2', true],
        ['the fixed release', minor, '4.1.3', false],
        ['a moving tag, which is already past the fix', minor, '4', false],
        ['a moving tag of a line that never got the fix', major, '45', true],
        ['a moving tag of the fixed line', major, '46', false],
        [
            'a fix named by a short tag',
            advisory(range({ introduced: '0' }, { fixed: '41' })),
            '40.9.0',
            true,
        ],
        ['a range with no end, before its real end', open, '2.27.0', true],
        ['a range with no end, after its real end', open, '4', false],
        ['one bad release, by its full version', listed, '0.69.4', true],
        [
            'one bad release, replaced since under the same tag',
            listed,
            '1',
            false,
        ],
        [
            'a withdrawn advisory',
            { ...minor, withdrawn: '2026-01-01T00:00:00Z' },
            '4.1.2',
            false,
        ],
    ] as const)('%s', (_name, body, version, expected) => {
        expect(actionAffected(body, 'Acme/Build', version)).toBe(expected);
    });
});

describe('checking actions on OSV', () => {
    const source = () => {
        const s = inventory(
            repository,
            new Map([
                [
                    WORKFLOW,
                    'on: push\npermissions: {}\njobs:\n  a:\n    runs-on: x\n    steps:\n      - uses: Acme/Build@v4.1.2\n      - uses: acme/fine@v1.0.0\n      - uses: example/own@v1.0.0\n',
                ],
            ]),
            new Map(),
        );
        return s;
    };
    const body = advisory(range({ introduced: '4.0.0' }, { fixed: '4.1.3' }));
    const server = (vuln: () => Response) => {
        const sent: { url: string; body?: any }[] = [];
        const request = (async (url: string, init?: RequestInit) => {
            const q = init?.body ? JSON.parse(String(init.body)) : undefined;
            sent.push({ url, body: q });
            if (!q) return vuln();
            return Response.json({
                results: q.queries.map((x: any) =>
                    // As the real service: names match exactly, and a
                    // version of an action is never matched.
                    x.package.name === 'acme/build' && !x.version
                        ? { vulns: [{ id: body.id }] }
                        : {},
                ),
            });
        }) as unknown as typeof fetch;
        return { request, sent };
    };

    it('asks by name alone, never the owner’s own, and compares the version here', async () => {
        const { request, sent } = server(() => Response.json(body));
        const { packages, partial } = await publishedAdvisories(
            source(),
            AbortSignal.timeout(1000),
            request,
        );
        expect(partial).toBe(false);
        expect(packages.map((p) => [p.name, p.ids])).toEqual([
            ['Acme/Build', [body.id]],
            ['acme/fine', []],
        ]);
        const text = JSON.stringify(sent);
        expect(text).not.toContain('example/own');
        expect(text).not.toContain('4.1.2');
        expect(source().uncheckedActions).toBe(1);

        const alerts = packageAlerts(packages, [
            advisoryDetail(body, new Set(['GitHub Actions:acme/build']))!,
        ]);
        expect(alerts).toMatchObject([
            {
                urgency: 'now',
                upgradeTo: '4.1.3',
                places: [WORKFLOW + ':7'],
            },
        ]);
        const prompt = upgradePrompt(alerts);
        expect(prompt).toContain('never guess a SHA');
        expect(prompt).not.toContain('publisher text');
    });

    it('fails the check when an advisory cannot be read, never reads as clean', async () => {
        const { request } = server(() => new Response('', { status: 503 }));
        await expect(
            publishedAdvisories(source(), AbortSignal.timeout(1000), request),
        ).rejects.toThrow('OSV unavailable');
    });
});
