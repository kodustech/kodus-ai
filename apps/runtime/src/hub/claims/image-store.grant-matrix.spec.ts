import { ImageStoreConfigSchema, planGrant, storeRepoName } from '@libs/runtime/fleet/image-store';
import { FakeImageStoreProvider } from '@libs/runtime/fleet/testing';

import type { CellSession } from '../hub-store';
import { InMemoryImageStoreBook } from '../testing';
import { ImageStoreService, type PreparedImageStore } from './image-store.service';

// THE GRANT MATRIX. For every bound-key kind and every side the hub grants a store credential to, the exact repositories
// and rights the credential names, each row with its reason. One rule decides all of them (docs/runtime/ci-jobs.md:354,
// shared-image-store.md section 4, S-52): what main's setup wrote is read by everyone; a PR writes only its own
// repository. A row that changes fails here, and the change is then decided in those documents first.
//
// Four chained defects came out of this table being implicit: the cache export that never landed, the import miss read
// as a hit, a Run's BASE side that was never granted `cache` (fe4f6d4414), and overlay builds that never imported.
// The cache row of every build side below is what keeps the third from coming back.

const ORG = 'org';
const ENV = 'env';
const SHA = 'a'.repeat(40);
const PREFIX = 'fake-store';

type Right = 'r' | 'rw';
type Side = 'base' | 'pr' | 'setup';
type Consumer = 'runtime' | 'setup' | 'suite';

interface Row {
    /** The claim's bound key, which says what kind of claim it is. */
    key: string;
    consumer: Consumer;
    side: Side;
    /** scope -> rights; a scope not listed is not granted at all. */
    repos: Partial<Record<'main' | 'pr' | 'cache', Right>>;
    why: string;
}

const MATRIX: Row[] = [
    // The default branch's own setup: the only writer of what everyone else reads.
    { key: `setup:${ORG}/h`, consumer: 'setup', side: 'setup', repos: { main: 'rw', cache: 'rw' }, why: "main's setup writes the images and the build cache everyone reads (S-52: only the default branch writes them)" },
    { key: `setup:${ORG}/h`, consumer: 'setup', side: 'base', repos: { main: 'rw', cache: 'rw' }, why: "a setup's base side is the default branch: it writes main and cache like its setup side" },
    { key: `setup:${ORG}/h`, consumer: 'setup', side: 'pr', repos: { main: 'r', cache: 'r' }, why: 'a PR setup reads what main wrote and writes neither (S-52)' },
    // The template: the default branch's build every Run starts from. It seeds the cache a PR build imports.
    { key: `template:${ORG}/${ENV}`, consumer: 'setup', side: 'setup', repos: { main: 'r', cache: 'rw' }, why: 'the template seeds the build cache a PR build imports; it never writes main nor a PR repository' },
    { key: `template:${ORG}/${ENV}`, consumer: 'setup', side: 'base', repos: { main: 'r', cache: 'rw' }, why: "a template's base side is still the default branch's build: it seeds the cache" },
    { key: `template:${ORG}/${ENV}`, consumer: 'setup', side: 'pr', repos: { main: 'r', cache: 'r' }, why: 'a PR side never writes main or cache, whatever the key (S-52)' },
    // A Run: BOTH sides build the project, both read what main's setup wrote; only the PR side writes, and only its own repository.
    { key: `run:${ORG}/r1`, consumer: 'runtime', side: 'base', repos: { main: 'r', cache: 'r' }, why: "the Run's base side builds too and imports main's cache; it writes nothing (fe4f6d4414: it once got main only)" },
    { key: `run:${ORG}/r1`, consumer: 'runtime', side: 'pr', repos: { main: 'r', cache: 'r', pr: 'rw' }, why: 'the PR side reads main and the cache and writes only its own pr-<sha> repository' },
    // A suite shard: pulls the PR image its builder pushed; main for the layers it shares.
    { key: `suite:${ORG}/s1/0`, consumer: 'suite', side: 'base', repos: { pr: 'r', main: 'r' }, why: 'a shard reads the PR image and main and writes nothing; it gets no cache because it pulls an image, not builds one' },
    { key: `suite:${ORG}/s1/0`, consumer: 'suite', side: 'pr', repos: { pr: 'r', main: 'r' }, why: 'same shard on the PR side: read-only on pr-<sha> and main' },
];

/** Claims that are never granted a store credential, whatever their key: only runtime, setup and suite claims build or pull images. */
const NEVER: Array<{ consumer: string; key: string; why: string }> = [
    { consumer: 'sandbox', key: `run:${ORG}/r1`, why: 'a sandbox claim builds no environment image' },
    { consumer: 'preview', key: `run:${ORG}/r1`, why: 'a preview serves a booted side; it builds and pulls nothing from the store' },
    { consumer: 'mcp', key: `run:${ORG}/r1`, why: 'an MCP claim is not a build' },
    { consumer: 'custom_agent', key: `run:${ORG}/r1`, why: 'a custom agent claim is not a build' },
    { consumer: 'runtime', key: `run:other-org/r1`, why: "a bound key of another org's names no grant (the org segment of the key must be the claim's)" },
    { consumer: 'runtime', key: 'host:unbound', why: 'a key of no known kind names no grant' },
];

const session = (boundKey: string): CellSession => ({ cellId: 'cell-s', replicaId: 'r', replicaUrl: 'http://r', owner: 'kodus', driver: 'docker-gvisor', features: ['imageStore'], poolId: 'agent37', boundKey });

function service() {
    const provider = new FakeImageStoreProvider();
    const svc = new ImageStoreService({
        book: new InMemoryImageStoreBook(),
        pools: { imageStoreOf: async () => ImageStoreConfigSchema.parse({ provider: 'fake' }) },
        providerFor: () => provider,
        claimState: async () => null,
        metrics: { imageStoreGrant: () => undefined, imageStorePrImage: () => undefined },
        log: () => undefined,
        now: () => new Date('2026-12-01T12:00:00.000Z'),
        // A suite shard waits for its PR image; no builder exists here, so it does not wait.
        waitMs: 0,
        pollMs: 1,
        sleep: async () => undefined,
    });
    return svc;
}

const ask = (consumer: string, side: Side) => ({ organizationId: ORG, environmentId: ENV, consumer, ref: { side, sha: SHA } });
const rights = (g: { repos: ReadonlyArray<{ scope: string; pull: boolean; push: boolean }> }) => Object.fromEntries(g.repos.map((r) => [r.scope, `${r.pull ? 'r' : ''}${r.push ? 'w' : ''}`]));
const expected = (r: Row) => Object.fromEntries(Object.entries(r.repos).map(([scope, right]) => [scope, right]));

describe('the image store grant matrix', () => {
    it.each(MATRIX.map((r) => [`${r.key.split(':')[0]} ${r.consumer}/${r.side}`, r] as const))('%s: planGrant', (_name, row) => {
        const grant = planGrant({ organizationId: ORG, environmentId: ENV, boundKey: row.key, side: row.side, sha: SHA }, PREFIX) ?? [];
        // The reason is part of the assertion's message: a failing row says which documented rule it breaks.
        expect({ why: row.why, repos: rights({ repos: grant }) }).toEqual({ why: row.why, repos: expected(row) });
        // Names are the documented ones: o-<h(org)>/e-<h(org,env)>/{main,cache,pr-<h(sha)>}; main and cache carry no sha.
        for (const r of grant) expect(r.name).toBe(storeRepoName(PREFIX, ORG, ENV, r.scope, SHA));
    });

    // The hub's own door: what a claim.acquire gets minted for the same rows (the suite shard waits for a PR image first, tested apart).
    it.each(MATRIX.filter((r) => r.consumer !== 'suite').map((r) => [`${r.key.split(':')[0]} ${r.consumer}/${r.side}`, r] as const))('%s: prepare mints the same repositories', async (_name, row) => {
        const prepared = await service().prepare(session(row.key), ask(row.consumer, row.side), { claimId: `c-${row.key}-${row.side}`, cellId: 'cell-s' });
        const grant = (prepared as PreparedImageStore | undefined)?.grant;
        expect(grant).toBeDefined();
        expect(rights(grant!)).toEqual(expected(row));
    });

    it.each(NEVER.map((n) => [`${n.consumer} with ${n.key}`, n] as const))('no grant at all: %s', async (_name, n) => {
        await expect(service().prepare(session(n.key), ask(n.consumer, 'pr'), { claimId: 'c-never', cellId: 'cell-s' })).resolves.toBeUndefined();
    });

    it('the matrix pins the rule itself: no PR-side or suite row writes main or cache, and every build side of a Run reads the cache', () => {
        for (const r of MATRIX.filter((m) => m.side === 'pr' || m.key.startsWith('suite:'))) {
            expect({ key: r.key, side: r.side, main: r.repos.main === 'rw', cache: r.repos.cache === 'rw' }).toEqual({ key: r.key, side: r.side, main: false, cache: false });
        }
        for (const side of ['base', 'pr'] as const) expect(MATRIX.find((m) => m.key.startsWith('run:') && m.side === side)?.repos.cache).toBe('r');
    });
});
