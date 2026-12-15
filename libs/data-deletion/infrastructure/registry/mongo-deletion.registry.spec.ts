import * as fs from 'node:fs';
import * as path from 'node:path';

import {
    MONGO_DELETION_REGISTRY,
    MONGO_GLOBAL_COLLECTIONS,
    MONGO_USER_KEYED_COLLECTIONS,
} from './mongo-deletion.registry';

/**
 * Guard-rail: a new Mongo collection must be classified for organization
 * deletion. Every `@Schema({ collection })` in libs/ and apps/ is either in
 * the deletion registry, keyed by user, or declared global.
 */
const ROOT = path.resolve(__dirname, '../../../..');

function walk(dir: string, out: string[] = []): string[] {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === 'node_modules' || entry.name.startsWith('.'))
            continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (
            entry.name.endsWith('.ts') &&
            !entry.name.endsWith('.spec.ts')
        ) {
            out.push(full);
        }
    }
    return out;
}

const schemaCollections = (): Array<{
    collection: string;
    file: string;
    hasOrg: boolean;
}> =>
    ['libs', 'apps/api', 'apps/worker']
        .flatMap((dir) => walk(path.join(ROOT, dir)))
        .flatMap((file) => {
            const source = fs.readFileSync(file, 'utf8');
            if (
                !source.includes('@Schema(') &&
                !/new (mongoose\.)?Schema\b/.test(source)
            )
                return [];
            return [...source.matchAll(/collection:\s*['"]([^'"]+)['"]/g)].map(
                ([, collection]) => ({
                    collection,
                    file: path.relative(ROOT, file),
                    hasOrg: /organizationId/.test(source),
                }),
            );
        });

describe('Mongo deletion registry', () => {
    const registered = new Set(
        MONGO_DELETION_REGISTRY.map((t) => t.collection),
    );
    const classified = new Set([
        ...registered,
        ...MONGO_GLOBAL_COLLECTIONS,
        ...MONGO_USER_KEYED_COLLECTIONS.map((t) => t.collection),
    ]);

    it('finds the schemas it checks', () => {
        expect(schemaCollections().length).toBeGreaterThan(20);
    });

    it('classifies every collection', () => {
        const unclassified = schemaCollections().filter(
            (c) => !classified.has(c.collection),
        );
        expect(unclassified).toEqual([]);
    });

    it('deletes every collection whose schema holds an organization id', () => {
        const missing = schemaCollections().filter(
            (c) => c.hasOrg && !registered.has(c.collection),
        );
        expect(missing).toEqual([]);
    });

    it('declares no collection both global and deleted', () => {
        expect(
            MONGO_GLOBAL_COLLECTIONS.filter((c) => registered.has(c)),
        ).toEqual([]);
    });
});
