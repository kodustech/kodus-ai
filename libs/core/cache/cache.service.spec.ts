import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Test } from '@nestjs/testing';
import { createCache, type Cache } from 'cache-manager';

import { GlobalCacheModule } from './cache.module';
import { cacheFootprint } from './cache.service';

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('cacheFootprint', () => {
    it('counts the entries and value size of the store GlobalCacheModule builds', async () => {
        // The same call @nestjs/cache-manager makes for
        // CacheModule.register({ store: 'memory', max }): no `stores`.
        const cache = createCache({ ttl: 60_000 });
        await cache.set('a', 'x'.repeat(1024 * 1024));
        await cache.set('b', 'y');

        expect(cacheFootprint(cache)).toEqual({
            entries: 2,
            expired: 0,
            valueMb: 1,
        });
    });

    it('counts expired entries the store still holds until they are read', async () => {
        const cache = createCache({ ttl: 60_000 });
        await cache.set('old', 'v', 1);
        await wait(10);

        expect(cacheFootprint(cache)).toEqual({
            entries: 1,
            expired: 1,
            valueMb: 0,
        });
        await cache.get('old');
        expect(cacheFootprint(cache)).toEqual({
            entries: 0,
            expired: 0,
            valueMb: 0,
        });
    });

    // The app's cache is a Keyv 6 instance over a BoundedMemoryStore, which
    // Keyv 6 wraps in a KeyvMemoryAdapter: the gauge must reach the Map.
    it('reads the store GlobalCacheModule really builds', async () => {
        const moduleRef = await Test.createTestingModule({
            imports: [GlobalCacheModule],
        }).compile();
        const cache = moduleRef.get<Cache>(CACHE_MANAGER);
        await cache.set('a', 'x'.repeat(1024 * 1024), 60_000);

        const footprint = cacheFootprint(cache);
        expect(footprint.entries).toBe(1);
        expect(footprint.expired).toBe(0);
        expect(footprint.valueMb).toBeGreaterThanOrEqual(1);
        await moduleRef.close();
    });

    it('reports an unknown store instead of guessing', () => {
        expect(cacheFootprint({ stores: [] } as any)).toEqual({ entries: -1 });
    });
});
