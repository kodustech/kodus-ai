import picomatch from 'picomatch';

const defaults = [
    '**/*.{cy,spec}.{ts,tsx,js,jsx}',
    '**/*_spec.rb',
    '**/*Test.php',
    '**/*Tests.cs',
    '**/test_*.py',
    '**/*_test.go',
    '**/tests/*.rs',
    'tests/e2e/scenarios/*.ts',
    'tests/e2e/playwright/*.mjs',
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
