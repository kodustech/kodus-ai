import { registerMemoryGauge } from '@libs/core/infrastructure/memory/memory-gauges';
import { createLogger } from '@libs/core/log/logger';
import { CACHE_MANAGER } from '@nestjs/cache-manager';
import { Inject, Injectable } from '@nestjs/common';
import { Cache } from 'cache-manager';

/**
 * The Map behind the first store of a cache-manager cache, or undefined.
 * Keyv 5 exposes the Map itself as `keyv.store`; Keyv 6 wraps it in a
 * `KeyvMemoryAdapter`, whose own `store` is the Map.
 */
export function cacheBackingMap(
    cache: Cache,
): Map<string, unknown> | undefined {
    const store = (cache as any)?.stores?.[0]?.store;
    if (store instanceof Map) return store;
    const inner = store?.store;
    return inner instanceof Map ? inner : undefined;
}

/**
 * What the in-process cache holds: entries, the characters of their values
 * (JSON strings) and how many already expired. The store is a plain Map
 * that drops an expired entry only when it is read again, so `expired`
 * counts memory nothing will free. Reads the first store only, which is the
 * one GlobalCacheModule configures.
 */
export function cacheFootprint(cache: Cache): Record<string, number> {
    const map = cacheBackingMap(cache);
    if (!map) return { entries: -1 };
    const now = Date.now();
    let chars = 0;
    let expired = 0;
    for (const v of map.values()) {
        const value = v?.value ?? v;
        if (typeof value === 'string') chars += value.length;
        if (typeof v?.expires === 'number' && v.expires < now) expired++;
    }
    // The bounded store knows the bytes V8 holds; a plain Map only has lengths.
    const size =
        typeof (map as { heldBytes?: unknown }).heldBytes === 'number'
            ? (map as unknown as { heldBytes: number }).heldBytes
            : chars;
    return {
        entries: map.size,
        expired,
        valueMb: Math.round((size / 1024 / 1024) * 10) / 10,
    };
}

@Injectable()
export class CacheService {
    private readonly logger = createLogger(CacheService.name);
    constructor(@Inject(CACHE_MANAGER) private cacheManager: Cache) {
        registerMemoryGauge('cache', () => cacheFootprint(this.cacheManager));
    }

    async addToCache<T>(
        key: string | number,
        item: T,
        ttl: number = 60000, // 1 minute
    ): Promise<void> {
        const keyStr = String(key);
        try {
            await this.cacheManager.set(keyStr, JSON.stringify(item), ttl);
        } catch (error) {
            this.logger.error({
                message: 'Error adding item to cache with the key',
                context: CacheService.name,
                serviceName: 'CacheService',
                error: error,
                metadata: {
                    key: keyStr,
                },
            });
        }
    }

    async getFromCache<T>(key: string | number): Promise<T | null> {
        const keyStr = String(key);
        try {
            const value = await this.cacheManager.get<string>(keyStr);

            if (!value) {
                return null;
            }

            return JSON.parse(value) as T;
        } catch (error) {
            this.logger.error({
                message: 'Error retrieving item from cache with the key',
                context: CacheService.name,
                serviceName: 'CacheService',
                error: error,
                metadata: {
                    key: keyStr,
                },
            });
        }
    }

    async removeFromCache(key: string | number) {
        const keyStr = String(key);
        try {
            await this.cacheManager.del(keyStr);
        } catch (error) {
            this.logger.error({
                message: 'Error removing item from cache with the key',
                context: CacheService.name,
                serviceName: 'CacheService',
                error: error,
                metadata: {
                    key: keyStr,
                },
            });
        }
    }

    async clearCache() {
        try {
            await this.cacheManager.clear();
        } catch (error) {
            this.logger.error({
                message: 'Error clearing the cache',
                context: CacheService.name,
                serviceName: 'CacheService',
                error: error,
            });
        }
    }

    async cacheExists(key: string | number): Promise<boolean> {
        const keyStr = String(key);
        try {
            const value = await this.cacheManager.get(keyStr);

            return !!value;
        } catch (error) {
            this.logger.error({
                message:
                    'Error checking the existence of the item in the cache with the key',
                context: CacheService.name,
                serviceName: 'CacheService',
                error: error,
                metadata: {
                    key: keyStr,
                },
            });
            return false;
        }
    }

    async getMultipleFromCache<T>(keys: string[]): Promise<(T | null)[]> {
        try {
            const values = await Promise.all(
                keys.map((key) => this.getFromCache<T>(key)),
            );

            return values;
        } catch (error) {
            this.logger.error({
                message: 'Error retrieving multiple items from the cache',
                context: CacheService.name,
                serviceName: 'CacheService',
                error: error,
            });
            return [];
        }
    }
}
