import 'reflect-metadata';

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';

import { isConnectionScopedReadPolicy } from '@libs/identity/infrastructure/adapters/services/permissions/policy.handlers';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() }),
}));

/**
 * A member granted only some Git connections reads the Runtime screens. The policy guard refuses them on a route
 * that reads a connection-scoped resource unless the route says it applies the scope itself, so every such Runtime
 * route must say so: one that does not answers 403 to them on its screen.
 */
const DIR = join(__dirname, '..');
const CHECK_POLICIES_KEY = 'check_policy';
const APPLIES_CONNECTION_SCOPE_KEY = 'applies_connection_scope';

/** Routes that refuse such a member on purpose. Each names why. */
const REFUSES: Record<string, string> = {
    // The code review settings read, scoped since before the Runtime: they hold every repository's settings.
    'RuntimeSettingsController.getSettings': 'per-repository settings',
    'RuntimeSettingsController.getBilling': 'code review settings read',
    'RuntimeSettingsController.getMachineMinutes': 'code review settings read',
};

type Ctor = { name: string; prototype: Record<string, unknown> };

function controllers(): Ctor[] {
    const out: Ctor[] = [];
    for (const file of readdirSync(DIR).filter((f) => f.endsWith('.controller.ts'))) {
        const mod = require(join(DIR, file));
        for (const value of Object.values(mod)) {
            if (typeof value === 'function' && Reflect.hasMetadata(PATH_METADATA, value)) out.push(value as Ctor);
        }
    }
    return out;
}

describe('every Runtime route that reads a connection-scoped resource applies the scope', () => {
    const all = controllers();

    it('finds the Runtime controllers', () => {
        expect(all.length).toBeGreaterThan(8);
    });

    it('no such route refuses a member granted only some Git connections', () => {
        const refusing: string[] = [];
        let scoped = 0;
        for (const ctor of all) {
            for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
                const handler = ctor.prototype[name] as object;
                if (name === 'constructor' || typeof handler !== 'function' || !Reflect.hasMetadata(METHOD_METADATA, handler)) continue;
                const policies: unknown[] =
                    Reflect.getMetadata(CHECK_POLICIES_KEY, handler) ?? Reflect.getMetadata(CHECK_POLICIES_KEY, ctor) ?? [];
                if (!policies.some(isConnectionScopedReadPolicy)) continue;
                scoped++;
                const applies =
                    Reflect.getMetadata(APPLIES_CONNECTION_SCOPE_KEY, handler) ?? Reflect.getMetadata(APPLIES_CONNECTION_SCOPE_KEY, ctor);
                if (!applies && !REFUSES[`${ctor.name}.${name}`]) refusing.push(`${ctor.name}.${name}`);
            }
        }
        expect(scoped).toBeGreaterThan(5);
        expect(refusing).toEqual([]);
    });
});
