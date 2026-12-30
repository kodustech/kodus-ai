import 'reflect-metadata';

import { readdirSync } from 'node:fs';
import { join } from 'node:path';

import { GUARDS_METADATA, PATH_METADATA, METHOD_METADATA } from '@nestjs/common/constants';

import { IS_PUBLIC_KEY } from '@libs/identity/infrastructure/adapters/services/auth/public.decorator';

import { RuntimeReleaseGuard } from '../runtime-release.guard';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() }),
}));

/**
 * The release guard is the paid Runtime's door on the API: every route that starts or shows Runtime work must pass
 * it with the organization known. On a JWT route the global auth guard sets the user before any controller guard
 * runs. On a public route the route's own auth guard sets the principal, so the release guard must be listed after
 * it, where it decides; a listing before it (or on the class) only defers. A public route without that decision
 * would serve an unlicensed organization.
 */
const DIR = join(__dirname, '..');

/** Routes that serve no organization's Runtime data, so no release decision applies. Each names why. */
const UNGATED: Record<string, string> = {
    // The on-call surface stops and revokes Runtime work; it only cuts cost (RuntimeOncallGuard).
    'RuntimeOpsController.*': 'on-call stop/revoke',
    // Called by a cell for a Run already accepted, authenticated by its run token; a Run in flight finishes.
    'RuntimeLlmGatewayController.*': 'run-token LLM gateway',
    // Called by the worker for a Run or setup already accepted, authenticated by the source ticket the product sealed.
    'RuntimeSourceTarballController.*': 'source-ticket tarball for a PAT connection',
    // Public discovery document: names the endpoint, serves no organization's data.
    'RuntimeA2AController.card': 'A2A discovery card',
    // Answers the web whether to show the Runtime: the gate's own yes or no, never Runtime data. Gated, it would 404.
    'RuntimeEntitlementController.*': 'release decision itself',
    // A key's repositories also serve the deep scan release gate: KeyRepositoriesGuard decides, open with either product.
    'TeamCliKeyRepositoriesController.*': 'Runtime or deep scan release decision',
    // The image of an already published PR comment, fetched by GitHub's camo with no login: the token is its only credential, and it lives no longer than the evidence.
    'RuntimePublicEvidenceController.*': 'public screenshot link of a published comment',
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

function routes(ctor: Ctor): string[] {
    return Object.getOwnPropertyNames(ctor.prototype).filter((name) => {
        const fn = ctor.prototype[name];
        return name !== 'constructor' && typeof fn === 'function' && Reflect.hasMetadata(METHOD_METADATA, fn);
    });
}

const guardsOf = (target: object): unknown[] => (Reflect.getMetadata(GUARDS_METADATA, target) as unknown[]) ?? [];
const isUngated = (ctor: string, route: string) => UNGATED[`${ctor}.*`] || UNGATED[`${ctor}.${route}`];

describe('every Runtime route passes the release guard with its organization known', () => {
    const all = controllers();

    it('finds the Runtime controllers', () => {
        expect(all.length).toBeGreaterThan(8);
    });

    it('no route is left without the release decision', () => {
        const open: string[] = [];
        for (const ctor of all) {
            for (const route of routes(ctor)) {
                if (isUngated(ctor.name, route)) continue;
                const handler = ctor.prototype[route] as object;
                const isPublic = Reflect.getMetadata(IS_PUBLIC_KEY, handler) ?? Reflect.getMetadata(IS_PUBLIC_KEY, ctor);
                const classGuards = guardsOf(ctor);
                const methodGuards = guardsOf(handler);
                const chain = [...classGuards, ...methodGuards];
                if (!isPublic) {
                    if (!chain.includes(RuntimeReleaseGuard)) open.push(`${ctor.name}.${route}: no release guard`);
                    continue;
                }
                // Public: the deciding listing is the one after the route's own auth guard, in the same list.
                const decides = [classGuards, methodGuards].some((list) => list.indexOf(RuntimeReleaseGuard) > 0);
                if (!decides) open.push(`${ctor.name}.${route}: public, release guard not after its auth guard`);
            }
        }
        expect(open).toEqual([]);
    });

    it('every exemption names a route that exists', () => {
        const known = new Set(all.flatMap((c) => [`${c.name}.*`, ...routes(c).map((r) => `${c.name}.${r}`)]));
        expect(Object.keys(UNGATED).filter((k) => !known.has(k))).toEqual([]);
    });
});
