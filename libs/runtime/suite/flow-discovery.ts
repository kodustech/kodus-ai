import picomatch from 'picomatch';

const defaults = [
    '**/*.cy.{ts,tsx,js,jsx}',
    '**/*.e2e.{ts,tsx,js,jsx}',
    '**/*.e2e-spec.{ts,tsx,js,jsx}',
    '{e2e,cypress,playwright}/**/*.{spec,test}.{ts,tsx,js,jsx}',
    '**/{e2e,cypress,playwright}/**/*.{spec,test}.{ts,tsx,js,jsx}',
    'tests/e2e/scenarios/*.ts',
    'tests/e2e/playwright/*.mjs',
    '**/spec/{system,features,e2e}/**/*_spec.rb',
    '**/tests/{Browser,E2E,e2e}/**/*Test.php',
    '**/tests/{E2E,e2e}/**/*Tests.cs',
    '**/tests/{e2e,E2E}/**/test_*.py',
    '**/*_e2e_test.go',
    '**/e2e/**/*_test.go',
    '**/tests/e2e/**/*.rs',
];

export function discoverFlowsFromTree(
    tree: readonly string[],
    suite?: { specs: string; cwd?: string },
) {
    const match = picomatch(suite?.specs ?? defaults);
    const prefix =
        suite?.cwd && suite.cwd !== '.'
            ? suite.cwd.replace(/\/$/, '') + '/'
            : '';
    const specs = [
        ...new Set(
            tree
                .filter(
                    (path) =>
                        path.startsWith(prefix) &&
                        !/(^|\/)(node_modules|dist|\.next)(\/|$)|(^|\/)index\.ts$/.test(
                            path,
                        ),
                )
                .map((path) => path.slice(prefix.length))
                .filter((path) => match(path)),
        ),
    ].sort();
    const groups = new Map<string, string[]>();
    for (const path of specs) {
        const directory = path.split('/').at(-2) ?? 'Tests';
        const name = directory
            .replace(/[-_]+/g, ' ')
            .replace(/\b\w/g, (ch) => ch.toUpperCase());
        const group = groups.get(name) ?? [];
        group.push(path);
        groups.set(name, group);
    }
    return {
        specs,
        flows: [...groups].map(([name, specs]) => ({ name, specs })),
    };
}
