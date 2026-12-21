import { baseContentOf, codeChangedLines, isDocumentation, isNonServableFile, keepsItsPathAndContent, noEffectReason } from './no-effect';

// Whether a changed file can alter what runs, by its parser: a change that
// moves only comments, blank lines or layout has none (planner-eval.md fix 1).

const file = (path: string, base: string, head: string) => {
    // A one-hunk patch of the whole file: every base line removed, every head line added.
    const b = base.split('\n');
    const h = head.split('\n');
    const patch = [`@@ -1,${b.length} +1,${h.length} @@`, ...b.map((l) => `-${l}`), ...h.map((l) => `+${l}`)].join('\n');
    return { path, patch, content: head };
};

describe('baseContentOf', () => {
    it('rebuilds the base from the head and the patch', () => {
        const head = 'a\nB\nc\nd';
        expect(baseContentOf('@@ -1,3 +1,3 @@\n a\n-b\n+B\n c', head)).toBe('a\nb\nc\nd');
    });

    it('rebuilds nothing when the patch and the content disagree', () => {
        expect(baseContentOf('@@ -1,2 +1,2 @@\n a\n+X', 'a\nY')).toBeUndefined();
    });
});

describe('noEffectReason', () => {
    it('a comment added to a TypeScript file has no effect', () => {
        expect(noEffectReason(file('src/a.ts', 'export const a = 1;', 'export const a = 1;\n\n// why'))).toBeDefined();
    });

    it('re-indenting TypeScript has no effect', () => {
        expect(noEffectReason(file('src/a.ts', 'function f() {\nreturn 1;\n}', 'function f() {\n    return 1;\n}'))).toBeDefined();
    });

    it('a changed literal is an effect', () => {
        expect(noEffectReason(file('src/a.ts', "const limit = '1024kb';", "const limit = '1mb';"))).toBeUndefined();
    });

    it('text that looks like a comment inside JSX is page text, an effect', () => {
        expect(noEffectReason(file('app/page.tsx', 'const P = () => <p>\n  a\n</p>;', 'const P = () => <p>\n  a\n  // b\n</p>;'))).toBeUndefined();
    });

    it('a comment marker inside a template literal is string content, an effect', () => {
        expect(noEffectReason(file('src/a.ts', 'const q = `\nselect 1\n`;', 'const q = `\nselect 1\n-- x\n`;'))).toBeUndefined();
        expect(noEffectReason(file('src/a.ts', 'const q = `\nselect 1\n`;', 'const q = `\nselect 1\n// x\n`;'))).toBeUndefined();
    });

    it('a line break that changes what JavaScript parses (return on its own line) is an effect', () => {
        expect(noEffectReason(file('src/a.js', 'function f() { return x; }', 'function f() { return\nx; }'))).toBeUndefined();
    });

    it('a file that does not parse is never judged', () => {
        expect(noEffectReason(file('src/a.ts', 'const a = 1;', 'const a = ;\n// x'))).toBeUndefined();
    });

    it('a Go comment has no effect; joining two Go lines does', () => {
        expect(noEffectReason(file('main.go', 'package main\nfunc f() {}', 'package main\n// note\nfunc f() {}'))).toBeDefined();
        expect(noEffectReason(file('main.go', 'package main\nvar a = 1\nvar b = 2', 'package main\nvar a = 1 var b = 2'))).toBeUndefined();
    });

    it('a Python comment has no effect; a change of indentation does', () => {
        expect(noEffectReason(file('app.py', 'def f():\n    return 1', '# note\ndef f():\n    return 1'))).toBeDefined();
        expect(noEffectReason(file('app.py', 'if a:\n    b()\nc()', 'if a:\n    b()\n    c()'))).toBeUndefined();
    });

    it('a README or a license is documentation; a Markdown file an app may serve is not', () => {
        expect(isDocumentation('README.md')).toBe(true);
        expect(isDocumentation('packages/x/CHANGELOG.md')).toBe(true);
        expect(isDocumentation('LICENSE')).toBe(true);
        expect(isDocumentation('.github/PULL_REQUEST_TEMPLATE.md')).toBe(true);
        expect(isDocumentation('content/blog/README.md')).toBe(false);
        expect(isDocumentation('docs/guide.md')).toBe(false);
    });

    it("an agent's notes are documentation even under src/: no request reaches them", () => {
        expect(isDocumentation('apps/runtime/src/shared/persistence/AGENTS.md')).toBe(true);
        expect(isDocumentation('src/CLAUDE.md')).toBe(true);
        expect(isDocumentation('app/GEMINI.md')).toBe(true);
        expect(isDocumentation('src/agents-guide.md')).toBe(false);
    });

    it.each([
        ['a Go embed path', 'main.go', 'package main\n\n//go:embed static/v1/*\nvar files embed.FS', 'package main\n\n//go:embed static/v2/*\nvar files embed.FS'],
        ['a Go build constraint', 'main.go', '//go:build linux\n\npackage main', '//go:build darwin\n\npackage main'],
        ['an old Go build tag', 'main.go', '// +build linux\n\npackage main', '// +build darwin\n\npackage main'],
        ['a cgo preamble', 'c.go', 'package c\n\n// #cgo LDFLAGS: -lm\nimport "C"', 'package c\n\n// #cgo LDFLAGS: -lz\nimport "C"'],
        ['a JSX import source', 'app/page.tsx', '/** @jsxImportSource react */\nexport const P = () => <p />;', '/** @jsxImportSource preact */\nexport const P = () => <p />;'],
        ['a JSX pragma inside a block comment', 'app/page.jsx', '/**\n * @jsx h\n */\nexport const P = () => <p />;', '/**\n * @jsx createElement\n */\nexport const P = () => <p />;'],
        ['a bundler magic comment', 'src/a.ts', 'export const m = import(/* webpackChunkName: "a" */ "./m");', 'export const m = import(/* webpackMode: "eager" */ "./m");'],
        ['a TypeScript check directive', 'src/a.ts', '// @ts-nocheck\nexport const a = 1;', 'export const a = 1;'],
        ['a Python encoding line', 'app.py', '# -*- coding: utf-8 -*-\nx = 1', '# -*- coding: latin-1 -*-\nx = 1'],
        ['a shebang', 'run.py', '#!/usr/bin/env python3\nx = 1', '#!/usr/bin/env python2\nx = 1'],
    ])('a changed directive comment (%s) is an effect', (_what, path, base, head) => {
        expect(noEffectReason(file(path, base, head))).toBeUndefined();
    });

    it('a plain comment next to a directive still has no effect', () => {
        const content = '//go:build linux\n\n// Package main runs it.\npackage main';
        const patch = ['@@ -1,3 +1,4 @@', ' //go:build linux', ' ', '+// Package main runs it.', ' package main'].join('\n');
        expect(noEffectReason({ path: 'main.go', patch, content })).toBeDefined();
    });

    it('a language with no parser here is never judged', () => {
        expect(noEffectReason(file('config.yaml', 'a: 1', 'a: 1\n# x'))).toBeUndefined();
    });
});

describe('codeChangedLines', () => {
    it('counts the rows that touch code, not the comments or blank lines around them', () => {
        const head = '// a\nconst x = 2;\n\nconst y = 1;';
        const patch = '@@ -1,3 +1,4 @@\n+// a\n-const x = 1;\n+const x = 2;\n \n const y = 1;';
        expect(codeChangedLines({ path: 'a.ts', patch, content: head })).toEqual([2]);
    });
});

describe('isNonServableFile (an allowlist: only what never ships may count as unreachable)', () => {
    it.each([
        'tsconfig.json', 'tsconfig.build.json', 'nest-cli.json', 'angular.json', 'babel.config.json', '.babelrc',
        'nginx.conf', 'nginx/default.conf', 'haproxy.cfg', 'php.ini', 'uwsgi.ini', 'vercel.json', 'netlify.toml', 'app.yaml',
        'serverless.yml', 'openapi.yaml', 'config/packages/security.yaml', 'config/routes.yaml', 'WEB-INF/web.xml',
        'locales/en.json', 'messages/pt.yml', 'i18n/fr.json', 'appsettings.json', 'config/default.json', 'lib/data/countries.json',
        'server/rules.json', 'packages/core/catalog.json', 'db/seeds/roles.csv', '.dockerignore', '.gitattributes', '.gitignore',
        'pubspec.yaml', 'pnpm-workspace.yaml', '.yarnrc.yml', 'environment.yml', 'rust-toolchain.toml', '.cargo/config.toml',
        'gradle/libs.versions.toml', 'gradle/wrapper/gradle-wrapper.properties', 'stack.yaml', 'requirements.txt', 'prompts/review.md',
        'docs/runbook.md', 'scripts/migrate.psql', '.husky/pre-commit', '.devcontainer/devcontainer.json', '.gitlab-ci.yml',
        '.github/workflows/ci.yml', '.github/actions/setup/action.yml', '.github/setup/action.yaml', '.github/scripts/release.sh',
        '.github/hooks/prepare.js', 'scripts/boot.ts', 'src/db/migrations/003.sql', 'src/queries/get_user.sql', 'app/sql/orders.sql',
        'apps/api/src/persistence/grants.sql', 'internal/views/report.sql',
    ])('%s does not qualify', (path) => {
        expect(isNonServableFile(path)).toBe(false);
    });

    it.each([
        'scripts/grants.sql', 'db/migrations/002_roles.SQL', 'prisma/migrations/20260101_init/migration.sql', 'supabase/migrations/001_roles.sql',
        '.github/CODEOWNERS', '.github/dependabot.yml', '.github/labeler.yml',
        '.github/ISSUE_TEMPLATE/bug.md', '.vscode/settings.json', '.idea/workspace.xml', '.editorconfig', '.prettierrc', '.prettierrc.json',
        'apps/web/.eslintrc.cjs', '.markdownlint.yaml',
    ])('%s qualifies', (path) => {
        expect(isNonServableFile(path)).toBe(true);
    });

    // A .sql file qualifies only inside a migration, seed or script directory: anywhere else it may be a query the app
    // embeds or loads (sqlc and go:embed, aiosql, yesql, HugSQL, pg-promise QueryFile, Java resources).
    it.each([
        'internal/db/queries/users.sql', 'lib/queries/get_user.sql', 'resources/sql/users.sql', 'cmd/server/schema.sql',
        'apps/api/sql/x.sql', 'packages/db/queries/x.sql', 'db/schema.sql', 'schema.sql', 'test/fixtures/schema.sql',
        'server/scripts/cleanup.sql', 'db/queries/migrations/001.sql', 'internal/db/migrations/001_init.sql',
        'src/main/resources/db/migration/V1__init.sql', 'lib/seeds/roles.sql', 'scripts/sql/report.sql', 'app/db/migrate/001.sql',
    ])('the SQL file %s does not qualify: it sits where an app keeps the queries it runs, or in no migration, seed or script directory', (path) => {
        expect(isNonServableFile(path)).toBe(false);
    });

    it.each([
        'db/migrate/20260101120000_add_roles.sql', 'db/seeds/002_roles.sql', 'db/seed/roles.sql', 'seeds/roles.sql', 'migrations/001.sql',
        'scripts/runtime/grants.sql', 'apps/api/scripts/backfill.sql', 'packages/db/migrations/001_init.sql', 'services/billing/scripts/fix.sql',
    ])('the SQL file %s qualifies: it is a migration, a seed or a repository script', (path) => {
        expect(isNonServableFile(path)).toBe(true);
    });
});

describe('keepsItsPathAndContent (only a file edited or added in place may count as unreachable)', () => {
    it('an added or edited file with readable changed rows keeps its path and content', () => {
        expect(keepsItsPathAndContent({ patch: '@@ -0,0 +1,1 @@\n+GRANT SELECT ON runs TO reader;' })).toBe(true);
        expect(keepsItsPathAndContent({ patch: '@@ -1,2 +1,2 @@\n-GRANT SELECT ON runs TO writer;\n+GRANT SELECT ON runs TO reader;\n COMMIT;' })).toBe(true);
    });

    it.each([
        ['a renamed file', { previousPath: 'src/queries/002.sql', patch: '@@ -1,1 +1,1 @@\n-a\n+b' }],
        ['a renamed file with no change of content', { previousPath: 'src/queries/002.sql', patch: '' }],
        ['a deleted file', { patch: '@@ -1,2 +0,0 @@\n-GRANT SELECT ON runs TO reader;\n-COMMIT;' }],
        ['a file with no patch (too large or binary)', { patch: '' }],
        ['a file with no patch at all', {}],
        ['a patch with no changed row (a mode change)', { patch: '@@ -1,1 +1,1 @@\n COMMIT;' }],
        ['a patch that does not parse', { patch: '@@ -1,1 +1,1 @@\n?what' }],
    ])('%s does not', (_label, file) => {
        expect(keepsItsPathAndContent(file)).toBe(false);
    });
});
