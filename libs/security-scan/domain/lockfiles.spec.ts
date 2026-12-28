import {
    declaresPackages,
    manifestsWithoutLock,
    isLockfile,
    imageRuntime,
    lockfileEcosystem,
    lockfilePackages,
    runtimeOf,
} from './lockfiles';

const names = (path: string, body: string, owner?: string) =>
    lockfilePackages(path, body, owner)!.packages.map(
        (p) => p.name + '@' + p.version,
    );

it('knows each lockfile by name, wherever it is', () => {
    expect(lockfileEcosystem('svc/yarn.lock')).toBe('npm');
    expect(lockfileEcosystem('requirements-dev.txt')).toBe('PyPI');
    expect(lockfileEcosystem('api/go.mod')).toBe('Go');
    expect(lockfileEcosystem('Cargo.lock')).toBe('crates.io');
    expect(lockfileEcosystem('Gemfile.lock')).toBe('RubyGems');
    expect(lockfileEcosystem('composer.lock')).toBe('Packagist');
    expect(lockfileEcosystem('package.json')).toBeUndefined();
});

it('reads yarn v1 and berry, leaving workspace, patch and git entries out', () => {
    const v1 = [
        '"@babel/core@^7.0.0", "@babel/core@^7.1.0":',
        '  version "7.24.0"',
        '  resolved "https://registry.yarnpkg.com/x"',
        '',
        'lodash@^4.17.0:',
        '  version "4.17.20"',
        '',
        'private-lib@git+ssh://git@github.com/acme/private-lib.git:',
        '  version "1.0.0"',
        '',
    ].join('\n');
    expect(names('yarn.lock', v1)).toEqual([
        '@babel/core@7.24.0',
        'lodash@4.17.20',
    ]);
    const berry = [
        '"lodash@npm:^4.17.0":',
        '  version: 4.17.21',
        '',
        '"app@workspace:.":',
        '  version: 0.0.0-use.local',
        '',
        '"left-pad@patch:left-pad@npm%3A1.0.0#./p.patch":',
        '  version: 1.0.0',
        '',
    ].join('\n');
    const read = lockfilePackages('yarn.lock', berry)!;
    expect(read.packages.map((p) => p.name + '@' + p.version)).toEqual([
        'lodash@4.17.21',
    ]);
    expect(read.skipped).toBe(2);
});

it('reads only exact requirement pins', () => {
    const read = lockfilePackages(
        'requirements.txt',
        [
            '# comment',
            'Django==4.2.1',
            'requests[socks]==2.31.0 ; python_version > "3"',
            'flask>=2',
            '-r other.txt',
            'git+https://github.com/acme/lib.git',
        ].join('\n'),
    )!;
    expect(read.packages.map((p) => p.name + '@' + p.version)).toEqual([
        'django@4.2.1',
        'requests@2.31.0',
    ]);
    expect(read.skipped).toBe(2);
});

it('keeps Go modules of other owners, never the repository owner, its module or a replaced one', () => {
    const gomod = [
        'module github.com/acme/api',
        '',
        'go 1.22.1',
        'toolchain go1.22.5',
        '',
        'require (',
        '\tgolang.org/x/net v0.1.0',
        '\tgithub.com/acme/shared v1.2.0',
        '\tgithub.com/other/lib v1.0.0+incompatible // indirect',
        '\tgithub.com/fork/me v1.0.0',
        ')',
        'require github.com/gin-gonic/gin v1.9.0',
        'replace github.com/fork/me => ../me',
    ].join('\n');
    const read = lockfilePackages('go.mod', gomod, 'github.com/acme')!;
    expect(read.packages).toEqual([
        { name: 'golang.org/x/net', version: '0.1.0', direct: true },
        { name: 'github.com/other/lib', version: '1.0.0' },
        { name: 'github.com/gin-gonic/gin', version: '1.9.0', direct: true },
    ]);
    expect(read.skipped).toBe(2);
    expect(runtimeOf('go.mod', gomod)).toEqual([
        { name: 'go', version: '1.22.5', path: 'go.mod', line: 4 },
    ]);
});

it('keeps a module owner’s siblings private whatever the host says, in any case', () => {
    const gomod = [
        'module github.com/Acme/api',
        'require (',
        '\tgithub.com/acme/shared v1.0.0',
        '\tgithub.com/gin-gonic/gin v1.9.0',
        ')',
    ].join('\n');
    expect(
        lockfilePackages(
            'go.mod',
            gomod,
            'git.acme.internal/acme',
        )!.packages.map((p) => p.name),
    ).toEqual(['github.com/gin-gonic/gin']);
});

it('treats every requirement as private when the file names another index', () => {
    const read = lockfilePackages(
        'requirements.txt',
        '--extra-index-url https://pypi.acme.internal/simple\ncorp-lib==1.0.0\ndjango==4.2.1\n',
    )!;
    expect(read.packages).toEqual([]);
    expect(read.skipped).toBe(2);
});

it('reads crates.io packages only, not workspace or git crates', () => {
    const cargo = [
        '[[package]]',
        'name = "app"',
        'version = "0.1.0"',
        '',
        '[[package]]',
        'name = "serde"',
        'version = "1.0.190"',
        'source = "registry+https://github.com/rust-lang/crates.io-index"',
        '',
        '[[package]]',
        'name = "internal"',
        'version = "0.2.0"',
        'source = "git+https://github.com/acme/internal#abc"',
    ].join('\n');
    const read = lockfilePackages('Cargo.lock', cargo)!;
    expect(read.packages).toEqual([{ name: 'serde', version: '1.0.190' }]);
    expect(read.skipped).toBe(1);
});

it('reads poetry and uv from PyPI only', () => {
    const poetry = [
        '[[package]]',
        'name = "Jinja2"',
        'version = "2.4.1"',
        '',
        '[[package]]',
        'name = "corp"',
        'version = "1.0.0"',
        '',
        '[package.source]',
        'type = "legacy"',
        'url = "https://pypi.acme.internal/simple"',
    ].join('\n');
    expect(names('poetry.lock', poetry)).toEqual(['jinja2@2.4.1']);
    const uv = [
        '[[package]]',
        'name = "app"',
        'version = "0.1.0"',
        'source = { editable = "." }',
        '',
        '[[package]]',
        'name = "urllib3"',
        'version = "1.26.0"',
        'source = { registry = "https://pypi.org/simple" }',
        '',
        '[[package]]',
        'name = "corp"',
        'version = "1.0.0"',
        'source = { registry = "https://pypi.acme.internal/simple" }',
    ].join('\n');
    expect(names('uv.lock', uv)).toEqual(['urllib3@1.26.0']);
});

it('reads Pipfile.lock from the default index, marking develop as dev', () => {
    const lock = JSON.stringify({
        default: {
            django: { version: '==4.2.1' },
            corp: { version: '==1.0.0', index: 'acme' },
            local: { path: '.', editable: true },
        },
        develop: { pytest: { version: '==7.0.0' } },
    });
    expect(lockfilePackages('Pipfile.lock', lock)!.packages).toEqual([
        { name: 'django', version: '4.2.1' },
        { name: 'pytest', version: '7.0.0', dev: true },
    ]);
});

it('reads gems from rubygems.org only, with platform suffixes dropped', () => {
    const lock = [
        'GIT',
        '  remote: https://github.com/acme/gem.git',
        '  specs:',
        '    acme-gem (0.1.0)',
        '',
        'GEM',
        '  remote: https://rubygems.org/',
        '  specs:',
        '    nokogiri (1.15.0-x86_64-linux)',
        '    rack (2.2.3)',
        '      other (>= 1)',
        '',
        'GEM',
        '  remote: https://gems.acme.internal/',
        '  specs:',
        '    corp (1.0.0)',
        '',
        'PLATFORMS',
        '  ruby',
    ].join('\n');
    const read = lockfilePackages('Gemfile.lock', lock)!;
    expect(read.packages.map((p) => p.name + '@' + p.version)).toEqual([
        'nokogiri@1.15.0',
        'rack@2.2.3',
    ]);
    expect(read.skipped).toBe(1);
});

it('reads composer packages published on Packagist only', () => {
    const lock = JSON.stringify({
        'packages': [
            {
                'name': 'guzzlehttp/guzzle',
                'version': 'v7.4.0',
                'notification-url': 'https://packagist.org/downloads/',
            },
            { name: 'acme/private', version: '1.0.0' },
        ],
        'packages-dev': [
            {
                'name': 'phpunit/phpunit',
                'version': '9.5.0',
                'notification-url': 'https://packagist.org/downloads/',
            },
        ],
    });
    expect(lockfilePackages('composer.lock', lock)!.packages).toEqual([
        { name: 'guzzlehttp/guzzle', version: '7.4.0' },
        { name: 'phpunit/phpunit', version: '9.5.0', dev: true },
    ]);
});

it('reads exact runtime pins from version files and images', () => {
    expect(runtimeOf('.nvmrc', 'v24.1.0\n')).toEqual([
        { name: 'node', version: '24.1.0', path: '.nvmrc', line: 1 },
    ]);
    // An alias or a major alone pins nothing exact.
    expect(runtimeOf('.nvmrc', 'lts/*')).toEqual([]);
    expect(runtimeOf('.node-version', '24')).toEqual([]);
    expect(
        runtimeOf('.tool-versions', 'ruby 3.2.0\nnodejs 22.3.0\ngolang 1.21.4'),
    ).toEqual([
        { name: 'node', version: '22.3.0', path: '.tool-versions', line: 2 },
        { name: 'go', version: '1.21.4', path: '.tool-versions', line: 3 },
    ]);
    expect(imageRuntime('node:24.1.0-alpine', 'Dockerfile', 3)).toEqual({
        name: 'node',
        version: '24.1.0',
        path: 'Dockerfile',
        line: 3,
    });
    expect(imageRuntime('golang:1.22.0@sha256:abc', 'Dockerfile')).toEqual({
        name: 'go',
        version: '1.22.0',
        path: 'Dockerfile',
    });
    expect(imageRuntime('node:24-alpine', 'Dockerfile')).toBeUndefined();
    expect(imageRuntime('acme/node:24.1.0', 'Dockerfile')).toBeUndefined();
});

it('refreshes after a merge on every lockfile the inventory reads, nothing else', () => {
    for (const path of [
        'package-lock.json',
        'web/pnpm-lock.yaml',
        'yarn.lock',
        'api/requirements.txt',
        'poetry.lock',
        'go.mod',
        'Cargo.lock',
        'Gemfile.lock',
        'composer.lock',
    ])
        expect(isLockfile(path)).toBe(true);
    for (const path of ['package.json', '.nvmrc', 'go.sum', 'src/yarn.lock.ts'])
        expect(isLockfile(path)).toBe(false);
});

it('reads a yarn.lock written to slow it down in no time', () => {
    const body = `a@1:\n${'\t\t\n'.repeat(40)}`;
    const start = Date.now();
    try {
        lockfilePackages('yarn.lock', body);
    } catch {
        // Not a readable lockfile: that is fine, taking forever is not.
    }
    expect(Date.now() - start).toBeLessThan(1000);
});

describe('manifests with no lockfile', () => {
    it('names a manifest no lockfile pins, in its folder or one above', () => {
        expect(
            manifestsWithoutLock([
                'package.json',
                'api/pyproject.toml',
                'api/requirements.txt',
                'web/package.json',
                'web/yarn.lock',
                'web/packages/ui/package.json',
                'rust/Cargo.toml',
                'examples/demo/package.json',
            ]),
        ).toEqual(['package.json', 'rust/Cargo.toml']);
        // A lockfile of another ecosystem pins nothing here.
        expect(manifestsWithoutLock(['package.json', 'Cargo.lock'])).toEqual([
            'package.json',
        ]);
    });

    it('counts only a manifest that declares packages, and one it cannot parse', () => {
        for (const [path, body] of [
            ['package.json', '{"dependencies":{"express":"^4"}}'],
            ['package.json', '{broken'],
            ['composer.json', '{"require":{"php":">=8","acme/x":"1"}}'],
            ['pyproject.toml', '[project]\ndependencies = [\n  "flask",\n]'],
            ['pyproject.toml', '[tool.poetry.dependencies]\nflask = "*"'],
            ['Cargo.toml', '[dependencies]\nserde = "1"'],
            ['Gemfile', "gem 'rails'"],
            ['setup.py', 'setup(install_requires=["flask"])'],
            [
                'setup.py',
                'setup(url="https://x#a", install_requires=["flask"])',
            ],
        ])
            expect([path, body, declaresPackages(path, body)]).toEqual([
                path,
                body,
                true,
            ]);
        for (const [path, body] of [
            ['package.json', '{"type":"module","dependencies":{}}'],
            ['composer.json', '{"require":{"php":">=8","ext-json":"*"}}'],
            ['pyproject.toml', '[tool.ruff]\nline-length = 100'],
            ['pyproject.toml', '[project]\ndependencies = []'],
            ['setup.py', 'setup(name="x")'],
            ['setup.py', '# install_requires moved\nsetup(name="x")'],
            ['setup.py', '"""No extras_require here."""\nsetup(name="x")'],
        ])
            expect([path, body, declaresPackages(path, body)]).toEqual([
                path,
                body,
                false,
            ]);
    });
});
