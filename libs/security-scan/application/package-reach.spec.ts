import { execFileSync, spawnSync } from 'node:child_process';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    rmSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Source } from '../domain/application-report';
import { packageReach, REACH_PACKAGES } from './package-reach';

let repo: string;
const sandbox = () => ({
    repoDir: repo,
    run: jest.fn(async (command: string) => {
        const r = spawnSync('sh', ['-c', command], { encoding: 'utf8' });
        return { stdout: r.stdout, stderr: r.stderr, exitCode: r.status ?? 1 };
    }),
});
function checkout(files: Record<string, string>) {
    repo = mkdtempSync(join(tmpdir(), 'reach-'));
    for (const [path, body] of Object.entries(files)) {
        mkdirSync(dirname(join(repo, path)), { recursive: true });
        writeFileSync(join(repo, path), body);
    }
    const git = (...args: string[]) =>
        execFileSync('git', ['-C', repo, ...args], { stdio: 'ignore' });
    git('init', '-q');
    git('add', '-A');
}
afterEach(() => rmSync(repo, { recursive: true, force: true }));

type Pkg = Source['packages'][number];
const pkg = (name: string, extra: Partial<Pkg> = {}): Pkg => ({
    name,
    version: '1.0.0',
    path: 'package-lock.json',
    parent: 'root',
    advisories: ['GHSA-xxxx-xxxx-xxxx'],
    ...extra,
});
const source = (packages: Pkg[], checked = true): Source =>
    ({
        repository: { id: '1', platform: 'github', host: 'github.com' },
        packages,
        resources: [],
        partial: false,
        ...(checked ? { advisoriesChecked: true } : {}),
    }) as never;
const osv = (body: unknown) =>
    jest.fn(async () => ({ ok: true, json: async () => body })) as never;

it('says where the code imports an npm package, and that a direct one it never imports is unused', async () => {
    checkout({
        'src/a.ts': "import x from 'left-pad';\n",
        'src/b.ts': 'const y = require("lodash/template");\n',
        'package.json': '{"dependencies":{"unused-lib":"1.0.0"}}',
    });
    const s = source([
        pkg('left-pad'),
        pkg('lodash'),
        pkg('unused-lib'),
        pkg('deep-dep', { parent: 'lockfile' }),
    ]);
    await packageReach(sandbox(), s);
    const [leftPad, lodash, unused, deep] = s.packages;
    expect(leftPad.reach).toEqual({
        status: 'imported',
        file: 'src/a.ts',
        line: 1,
    });
    expect(lodash.reach).toMatchObject({
        status: 'imported',
        file: 'src/b.ts',
    });
    // package.json names it, but package.json is not code.
    expect(unused.reach).toEqual({ status: 'unused' });
    // An indirect one is used by the package that pulls it in: no verdict.
    expect(deep.reach).toBeUndefined();
});

it('reads the Go functions an advisory lists and says when the code calls one', async () => {
    checkout({
        'cmd/server.go':
            'package main\nimport "golang.org/x/net/http2"\nfunc main() {\n\tsrv := &http2.Server{}\n\tsrv.ServeConn(c, nil)\n}\n',
    });
    const body = {
        id: 'GO-2022-0969',
        affected: [
            {
                package: { name: 'golang.org/x/net', ecosystem: 'Go' },
                ecosystem_specific: {
                    imports: [
                        {
                            path: 'golang.org/x/net/http2',
                            symbols: ['Server.ServeConn', 'serverConn.goAway'],
                        },
                    ],
                },
            },
        ],
    };
    const s = source([
        pkg('golang.org/x/net', {
            ecosystem: 'Go',
            path: 'go.mod',
            advisories: ['GO-2022-0969'],
        }),
    ]);
    const request = osv(body);
    await packageReach(sandbox(), s, undefined, request);
    expect(request).toHaveBeenCalledWith(
        'https://api.osv.dev/v1/vulns/GO-2022-0969',
        expect.objectContaining({ redirect: 'error' }),
    );
    expect(s.packages[0].reach).toEqual({
        status: 'called',
        file: 'cmd/server.go',
        line: 5,
        functions: ['ServeConn'],
    });
});

it('tells an imported Go package whose listed functions are not called from one the code never imports', async () => {
    const body = {
        affected: [
            {
                package: { name: 'golang.org/x/net', ecosystem: 'Go' },
                ecosystem_specific: {
                    imports: [
                        {
                            path: 'golang.org/x/net/http2',
                            symbols: ['Server.ServeConn'],
                        },
                    ],
                },
            },
        ],
    };
    const go = () =>
        pkg('golang.org/x/net', {
            ecosystem: 'Go',
            path: 'go.mod',
            advisories: ['GO-2022-0969'],
        });
    checkout({
        'a.go': 'package a\nimport "golang.org/x/net/http2"\nvar _ = http2.ErrCodeNo\n',
    });
    let s = source([go()]);
    await packageReach(sandbox(), s, undefined, osv(body));
    expect(s.packages[0].reach).toEqual({
        status: 'imported',
        file: 'a.go',
        line: 2,
        functionsNotSeen: true,
    });
    rmSync(repo, { recursive: true, force: true });
    // Another package of the module, not the affected one: imported, not unused.
    checkout({ 'a.go': 'package a\nimport "golang.org/x/net/html"\n' });
    s = source([go()]);
    await packageReach(sandbox(), s, undefined, osv(body));
    expect(s.packages[0].reach).toEqual({
        status: 'imported',
        file: 'a.go',
        line: 2,
        affectedNotImported: true,
    });
    rmSync(repo, { recursive: true, force: true });
    checkout({ 'a.go': 'package a\nimport "fmt"\n' });
    s = source([go()]);
    await packageReach(sandbox(), s, undefined, osv(body));
    expect(s.packages[0].reach).toEqual({ status: 'unused' });
});

it('says only what a match proves for PyPI, whose import name can differ', async () => {
    checkout({ 'app/main.py': 'import os\nfrom jinja2 import Template\n' });
    const s = source([
        pkg('jinja2', { ecosystem: 'PyPI', path: 'poetry.lock' }),
        pkg('pyyaml', { ecosystem: 'PyPI', path: 'poetry.lock' }),
    ]);
    await packageReach(sandbox(), s);
    expect(s.packages[0].reach).toEqual({
        status: 'imported',
        file: 'app/main.py',
        line: 2,
    });
    expect(s.packages[1].reach).toBeUndefined();
});

it('never runs a search for a name a shell could misread, nor reads a path it could', async () => {
    checkout({
        "x';touch PWNED;'.go":
            'package a\nimport "golang.org/x/net/http2"\nfunc f() { s.ServeConn() }\n',
    });
    const box = sandbox();
    const s = source([
        pkg("x'; touch PWNED; '"),
        pkg('--output=/tmp/x'),
        pkg('golang.org/x/net', {
            ecosystem: 'Go',
            path: 'go.mod',
            advisories: ['GO-1'],
        }),
    ]);
    await packageReach(
        box,
        s,
        undefined,
        osv({
            affected: [
                {
                    package: { name: 'golang.org/x/net', ecosystem: 'Go' },
                    ecosystem_specific: {
                        imports: [
                            {
                                path: 'golang.org/x/net/http2',
                                symbols: ['Server.ServeConn'],
                            },
                        ],
                    },
                },
            ],
        }),
    );
    expect(s.packages[0].reach).toBeUndefined();
    expect(s.packages[1].reach).toBeUndefined();
    expect(s.packages[2].reach).toMatchObject({ status: 'called' });
    expect(existsSync(join(repo, 'PWNED'))).toBe(false);
    for (const [command] of box.run.mock.calls)
        expect(command).not.toContain('--output');
});

it('looks nothing up without OSV consent, caps the lookups, and never calls a failed search unused', async () => {
    checkout({ 'a.ts': '' });
    let box = sandbox();
    await packageReach(box, source([pkg('left-pad')], false));
    expect(box.run).not.toHaveBeenCalled();

    box = sandbox();
    const many = source(
        Array.from({ length: REACH_PACKAGES + 10 }, (_, i) => pkg('p' + i)),
    );
    await packageReach(box, many);
    expect(box.run).toHaveBeenCalledTimes(REACH_PACKAGES);

    const broken = {
        repoDir: repo,
        run: jest.fn(async () => ({
            stdout: '',
            stderr: 'fatal: not a git repository',
            exitCode: 0,
        })),
    };
    const s = source([pkg('left-pad')]);
    await packageReach(broken, s);
    expect(s.packages[0].reach).toBeUndefined();
});

it('never calls a crate unused: its library name can differ from the package', async () => {
    checkout({
        'src/main.rs': 'use md5::compute;\nfn main() { tokio::spawn(x); }\n',
    });
    const s = source([
        pkg('tokio', { ecosystem: 'crates.io', path: 'Cargo.lock' }),
        pkg('md-5', { ecosystem: 'crates.io', path: 'Cargo.lock' }),
    ]);
    await packageReach(sandbox(), s);
    expect(s.packages[0].reach).toEqual({
        status: 'imported',
        file: 'src/main.rs',
        line: 2,
    });
    expect(s.packages[1].reach).toBeUndefined();
});

it('stops at its deadline without failing the scan, leaving the rest not looked up', async () => {
    checkout({ 'a.ts': '' });
    const slow = {
        repoDir: repo,
        run: jest.fn(
            (_command: string, opts?: { signal?: AbortSignal }) =>
                new Promise<{ stdout: string; exitCode: number }>(
                    (resolve, reject) => {
                        const t = setTimeout(
                            () => resolve({ stdout: '', exitCode: 1 }),
                            1000,
                        );
                        opts?.signal?.addEventListener('abort', () => {
                            clearTimeout(t);
                            reject(new Error('aborted'));
                        });
                    },
                ),
        ),
    };
    const s = source([pkg('a'), pkg('b'), pkg('c')]);
    await packageReach(slow, s, undefined, fetch, 50);
    expect(slow.run).toHaveBeenCalledTimes(1);
    expect(s.packages.every((p) => p.reach === undefined)).toBe(true);
});

it('finds an import quoted with backticks, in JavaScript and in Go', async () => {
    checkout({
        'src/a.js': 'const x = await import(`left-pad`);\n',
        'main.go':
            'package main\nimport `golang.org/x/net/http2`\nvar _ = http2.Server{}\n',
    });
    const s = source([
        pkg('left-pad'),
        pkg('golang.org/x/net', { ecosystem: 'Go', path: 'go.mod' }),
    ]);
    await packageReach(sandbox(), s);
    expect(s.packages.map((p) => p.reach?.status)).toEqual([
        'imported',
        'imported',
    ]);
});

it('never says a Go function was not found when not every importing file was searched', async () => {
    checkout(
        Object.fromEntries(
            Array.from({ length: 51 }, (_, i) => [
                `f${i}.go`,
                'package a\nimport "golang.org/x/net/http2"\n',
            ]),
        ),
    );
    const s = source([
        pkg('golang.org/x/net', {
            ecosystem: 'Go',
            path: 'go.mod',
            advisories: ['GO-2022-0969'],
        }),
    ]);
    await packageReach(
        sandbox(),
        s,
        undefined,
        osv({
            affected: [
                {
                    package: { name: 'golang.org/x/net', ecosystem: 'Go' },
                    ecosystem_specific: {
                        imports: [
                            {
                                path: 'golang.org/x/net/http2',
                                symbols: ['Server.ServeConn'],
                            },
                        ],
                    },
                },
            ],
        }),
    );
    expect(s.packages[0].reach).toMatchObject({ status: 'imported' });
    expect(s.packages[0].reach).not.toHaveProperty('functionsNotSeen');
});

it.each([
    [
        'a dot import',
        {
            'a.go': 'package a\nimport . "golang.org/x/net/http2"\nfunc f() { ServeConn(c) }\n',
        },
        ['ServeConn'],
    ],
    [
        'a function passed as a value',
        {
            'a.go': 'package a\nimport "golang.org/x/net/http2"\nvar f = http2.ServeConn\n',
        },
        ['ServeConn'],
    ],
    [
        'a call from another file of the package',
        {
            'a.go': 'package a\nimport "golang.org/x/net/http2"\nvar srv = &http2.Server{}\n',
            'b.go': 'package a\nfunc f() { srv.ServeConn(c, nil) }\n',
        },
        ['Server.ServeConn'],
    ],
    [
        'more functions than the search takes',
        {
            'a.go': 'package a\nimport "golang.org/x/net/http2"\nvar _ = http2.ErrCodeNo\n',
        },
        Array.from({ length: 41 }, (_, i) => `Listed${i}`),
    ],
])(
    'never says a Go function was not found with %s',
    async (_, files, symbols) => {
        checkout(files as Record<string, string>);
        const s = source([
            pkg('golang.org/x/net', {
                ecosystem: 'Go',
                path: 'go.mod',
                advisories: ['GO-2022-0969'],
            }),
        ]);
        await packageReach(
            sandbox(),
            s,
            undefined,
            osv({
                affected: [
                    {
                        package: { name: 'golang.org/x/net', ecosystem: 'Go' },
                        ecosystem_specific: {
                            imports: [
                                { path: 'golang.org/x/net/http2', symbols },
                            ],
                        },
                    },
                ],
            }),
        );
        expect(s.packages[0].reach).toMatchObject({
            status: 'imported',
            file: 'a.go',
            line: 2,
        });
        expect(s.packages[0].reach).not.toHaveProperty('functionsNotSeen');
    },
);

it('never says the affected Go package is not imported when one listed path cannot be searched', async () => {
    checkout({ 'a.go': 'package a\nimport "golang.org/x/net/html"\n' });
    const s = source([
        pkg('golang.org/x/net', {
            ecosystem: 'Go',
            path: 'go.mod',
            advisories: ['GO-2022-0969'],
        }),
    ]);
    await packageReach(
        sandbox(),
        s,
        undefined,
        osv({
            affected: [
                {
                    package: { name: 'golang.org/x/net', ecosystem: 'Go' },
                    ecosystem_specific: {
                        imports: [
                            { path: 'golang.org/x/net/http2' },
                            { path: 'golang.org/x/net/bad path' },
                        ],
                    },
                },
            ],
        }),
    );
    expect(s.packages[0].reach).toEqual({
        status: 'imported',
        file: 'a.go',
        line: 2,
    });
});

it('finds the affected Go package imported with backticks', async () => {
    checkout({ 'a.go': 'package a\nimport `golang.org/x/net/http2`\n' });
    const s = source([
        pkg('golang.org/x/net', {
            ecosystem: 'Go',
            path: 'go.mod',
            advisories: ['GO-2022-0969'],
        }),
    ]);
    await packageReach(
        sandbox(),
        s,
        undefined,
        osv({
            affected: [
                {
                    package: { name: 'golang.org/x/net', ecosystem: 'Go' },
                    ecosystem_specific: {
                        imports: [{ path: 'golang.org/x/net/http2' }],
                    },
                },
            ],
        }),
    );
    expect(s.packages[0].reach).toEqual({
        status: 'imported',
        file: 'a.go',
        line: 2,
    });
});
