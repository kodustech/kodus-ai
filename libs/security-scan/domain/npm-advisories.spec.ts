import type { Source } from './application-report';
import { publishedAdvisories, newAdvisoryIds } from './npm-advisories';
const pkg = {
    name: '@example/test',
    version: '1.0.0',
    parent: 'private',
    path: 'private',
    advisories: [],
};
const source = {
    packages: [pkg, pkg, { ...pkg, version: 'git+ssh://private' }],
    partial: false,
} as Source;
it('sends only unique pinned npm versions, follows pagination and deduplicates notices', async () => {
    const request = jest
        .fn()
        .mockResolvedValueOnce(
            Response.json({
                results: [{ vulns: [{ id: 'ID-1' }], next_page_token: 'p' }],
            }),
        )
        .mockResolvedValueOnce(
            Response.json({
                results: [{ vulns: [{ id: 'ID-1' }, { id: 'ID-2' }] }],
            }),
        );
    const snapshot = await publishedAdvisories(
        source,
        new AbortController().signal,
        request,
    );
    const query = {
        package: { name: pkg.name, ecosystem: 'npm' },
        version: pkg.version,
    };
    expect(request.mock.calls.map((call) => JSON.parse(call[1].body))).toEqual([
        { queries: [query] },
        { queries: [{ ...query, page_token: 'p' }] },
    ]);
    expect(snapshot).toEqual({
        partial: true,
        packages: [
            {
                name: pkg.name,
                version: pkg.version,
                ids: ['ID-1', 'ID-2'],
                // Pulled in by another package: what to upgrade instead.
                via: ['private'],
            },
        ],
    });
    expect(newAdvisoryIds(undefined, snapshot.packages)).toEqual([]);
    expect(
        newAdvisoryIds([], snapshot.packages.concat(snapshot.packages)),
    ).toEqual(['ID-1', 'ID-2']);
    expect(newAdvisoryIds(snapshot.packages, [])).toEqual([]);
});
it.each([[], [{ error: 'unavailable' }], [{ vulns: [{ id: '<unsafe>' }] }]])(
    'rejects incomplete or invalid responses %#',
    async (...results) => {
        await expect(
            publishedAdvisories(
                source,
                new AbortController().signal,
                async () => Response.json({ results }),
            ),
        ).rejects.toThrow();
    },
);
it('asks OSV per ecosystem, with the pinned Go toolchain as stdlib', async () => {
    const request = jest.fn().mockResolvedValueOnce(
        Response.json({
            results: [
                { vulns: [{ id: 'PYSEC-1' }] },
                {},
                { vulns: [{ id: 'GO-1' }] },
            ],
        }),
    );
    const snapshot = await publishedAdvisories(
        {
            packages: [
                {
                    ...pkg,
                    name: 'django',
                    version: '4.2.1',
                    parent: 'root',
                    ecosystem: 'PyPI',
                },
                {
                    ...pkg,
                    name: 'golang.org/x/net',
                    version: '0.1.0',
                    parent: 'lockfile',
                    ecosystem: 'Go',
                },
            ],
            runtimes: [{ name: 'go', version: '1.20.0', path: 'go.mod' }],
            partial: false,
        } as Source,
        new AbortController().signal,
        request,
    );
    expect(JSON.parse(request.mock.calls[0][1].body).queries).toEqual([
        { package: { name: 'django', ecosystem: 'PyPI' }, version: '4.2.1' },
        {
            package: { name: 'golang.org/x/net', ecosystem: 'Go' },
            version: '0.1.0',
        },
        { package: { name: 'stdlib', ecosystem: 'Go' }, version: '1.20.0' },
    ]);
    expect(snapshot.packages).toEqual([
        {
            name: 'django',
            version: '4.2.1',
            ecosystem: 'PyPI',
            ids: ['PYSEC-1'],
            direct: true,
        },
        {
            name: 'golang.org/x/net',
            version: '0.1.0',
            ecosystem: 'Go',
            ids: [],
        },
        {
            name: 'stdlib',
            version: '1.20.0',
            ecosystem: 'Go',
            ids: ['GO-1'],
            direct: true,
        },
    ]);
    // A newly read ecosystem starts with its own baseline.
    expect(
        newAdvisoryIds(
            [{ name: 'a', version: '1.0.0', ids: [] }],
            snapshot.packages,
        ),
    ).toEqual([]);
});
