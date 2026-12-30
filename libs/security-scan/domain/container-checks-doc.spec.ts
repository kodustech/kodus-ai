import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { COMPOSE_USE_RULES } from './repository-checks';

const page = readFileSync(
    join(
        __dirname,
        '../../../docs/en/how_to_use/security/container_checks.mdx',
    ),
    'utf8',
);
const block = page.slice(
    page.indexOf('<!-- compose-use:start -->'),
    page.indexOf('<!-- compose-use:end -->'),
);
const listed = (label: string) =>
    [
        ...(block.split('\n').find((l) => l.includes(label)) ?? '').matchAll(
            /`([^`]+)`/g,
        ),
    ].map((m) => m[1]);

describe('container checks doc', () => {
    it('documents exactly the patterns the Compose classifier uses', () => {
        expect(listed('Production name')).toEqual([
            ...COMPOSE_USE_RULES.prod.names,
        ]);
        expect(listed('Production folder')).toEqual([
            ...COMPOSE_USE_RULES.prod.directories,
        ]);
        expect(listed('Development name')).toEqual([
            ...COMPOSE_USE_RULES.dev.names,
        ]);
        expect(listed('Development folder')).toEqual([
            ...COMPOSE_USE_RULES.dev.directories,
        ]);
    });
});
