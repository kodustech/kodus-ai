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
