import { readFileSync } from 'fs';
import { join } from 'path';

const root = join(__dirname, '..', '..');
const read = (file: string) => readFileSync(join(root, file), 'utf8');

const scripts: Record<string, string> = JSON.parse(read('package.json')).scripts;

const ENTRYPOINTS: Record<string, string[]> = {
    'docker/prod-entrypoint.sh': [
        'migration:run:prod',
        'analytics:ensure-schema:prod',
        'analytics:migration:run:prod',
        'seed:prod',
    ],
    'docker/prod-entrypoint-mcp-manager.sh': [
        'mcp-manager:ensure-schema:prod',
        'mcp-manager:migration:run:prod',
    ],
};

const REMOVES_NPM =
    'rm -rf /usr/local/lib/node_modules/npm /usr/local/bin/npm /usr/local/bin/npx';

/** The text of one stage: from its FROM line to the next FROM. */
function stage(dockerfile: string, matcher: RegExp): string {
    const lines = read(dockerfile).split('\n');
    const start = lines.findIndex((line) => matcher.test(line));
    expect(start).toBeGreaterThanOrEqual(0);
    const end = lines.findIndex((line, i) => i > start && /^FROM /.test(line));
    return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

describe('production images run without npm', () => {
    it.each(Object.entries(ENTRYPOINTS))(
        '%s calls no npm or npx',
        (file) => {
            const commands = read(file)
                .split('\n')
                .filter((line) => !line.trim().startsWith('#'));
            expect(commands.filter((line) => /\b(npm|npx)\s/.test(line))).toEqual([]);
        },
    );

    it.each(
        Object.entries(ENTRYPOINTS).flatMap(([file, names]) =>
            names.map((name) => [file, name] as const),
        ),
    )('%s runs the same command as the %s script', (file, name) => {
        expect(scripts[name]).toBeDefined();
        expect(read(file)).toContain(scripts[name]);
    });

    it.each([
        ['docker/Dockerfile', /^FROM \$\{NODE_IMAGE\} AS runtime-common$/],
        ['docker/Dockerfile', /AS runtime-control-plane$/],
        ['docker/Dockerfile.web', /AS production$/],
        ['docker/Dockerfile.railway', /^FROM docker\.io\/library\/node:\S+$/],
    ])('%s stage %s removes npm', (file, matcher) => {
        expect(stage(file, matcher)).toContain(REMOVES_NPM);
    });
});
