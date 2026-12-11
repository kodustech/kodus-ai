import type { ClaimState } from '@libs/runtime/contracts/enums';
import { ImageStoreConfigSchema } from '@libs/runtime/fleet/image-store';
import { RUNTIME_LIMITS } from '@libs/runtime/health/stuck';
import { FakeImageStoreProvider } from '@libs/runtime/fleet/testing';

import type { CellSession } from '../hub-store';
import { InMemoryImageStoreBook } from '../testing';
import { bootGrantTtlSeconds, ImageStoreService, MAX_BOOT_GRANT_TTL_SECONDS, type PreparedImageStore, PR_IMAGE_MAX_ATTEMPTS_ABSOLUTE, PR_IMAGE_PUSH_HOLD_MS } from './image-store.service';

// The shard's wait for the PR image its builder pushes (docs/runtime/shared-image-store.md sections 5 and 6).

const SHA = 'a'.repeat(40);
const session: CellSession = { cellId: 'cell-s', replicaId: 'r', replicaUrl: 'http://r', owner: 'kodus', driver: 'docker-gvisor', features: ['imageStore'], poolId: 'agent37', boundKey: 'suite:org/s1/0' };
const ask = { organizationId: 'org', environmentId: 'env', consumer: 'suite', ref: { side: 'pr' as const, sha: SHA } };
const image = { fingerprint: 'f'.repeat(64), digest: `sha256:${'d'.repeat(64)}`, bytes: 1, pushMs: 1 };

function setup(over: { waitMs?: number; start?: string; noStore?: boolean } = {}) {
    const book = new InMemoryImageStoreBook();
    const claims = new Map<string, ClaimState>([['builder', 'bound']]);
    const readyAt = new Map<string, string>();
    const releasedAt = new Map<string, string>();
    const outcomes: string[] = [];
    const logs: { level: string; msg: string; extra: Record<string, unknown> }[] = [];
    let now = Date.parse(over.start ?? '2026-11-27T12:00:00.000Z');
    // Each poll lets a minute pass, and runs `onPoll`, which is where the builder does its work.
    let onPoll = (_n: number) => {};
    let polls = 0;
    const service = new ImageStoreService({
        book,
        pools: { imageStoreOf: async () => (over.noStore ? null : ImageStoreConfigSchema.parse({ provider: 'fake' })) },
        providerFor: () => new FakeImageStoreProvider(),
        claimState: async (id) => claims.get(id) ?? null,
        claimOf: async (id) => (claims.has(id) ? { state: claims.get(id)!, readyAt: readyAt.get(id) ?? null, releasedAt: releasedAt.get(id) ?? null, stateChangedAt: null, cellId: 'cell-s' } : null),
        sessionOf: async () => ({ ...session, boundKey: 'run:org/run-1' }),
        metrics: { imageStoreGrant: () => undefined, imageStorePrImage: (o) => void outcomes.push(o) },
        log: (level, msg, extra) => void logs.push({ level, msg, extra: extra ?? {} }),
        now: () => new Date(now),
        waitMs: over.waitMs ?? 10 * 60_000,
        sleep: async () => {
            now += 60_000;
            onPoll(++polls);
        },
    });
    const pending = () => book.startPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', expiresAt: '2099-01-01T00:00:00.000Z' });
    return { service, book, claims, readyAt, releasedAt, now: () => now, advance: (ms: number) => void (now += ms), outcomes, logs, pending, onPoll: (f: (n: number) => void) => void (onPoll = f), polls: () => polls };
}

// Finding (QA): a setup said "build cache not saved" while the hub logged nothing about why: a pool with no (or an
// invalid) imageStore block returned no grant without a word.
describe('a pool with no image store', () => {
    it('grants nothing and says so in the hub log, naming the pool', async () => {
        const ctx = setup({ noStore: true });
        const prepared = await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toBeUndefined();
        expect(ctx.logs.find((l) => l.msg === 'image_store.none_on_pool')?.extra).toEqual({ poolId: session.poolId, claimId: 'shard-0', cellId: 'cell-s', environmentId: 'env', orgId: 'org' });
    });
});

describe('a suite shard waiting for its PR image', () => {
    it('waits while the builder is pushing and takes the digest the moment it is ready', async () => {
        const ctx = setup();
        await ctx.pending();
        ctx.onPoll((n) => {
            if (n === 2) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'ready', images: [image] });
        });
        const prepared = (await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prepared?.prImages).toEqual([{ fingerprint: image.fingerprint, digest: image.digest }]);
        expect(ctx.polls()).toBe(2);
        expect(ctx.outcomes).toEqual(['waited_ready']);
    });

    it('does not wait at all when no builder asked to push this PR: the shard builds as it does today', async () => {
        const ctx = setup();
        const prepared = (await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prepared?.grant).toBeDefined();
        expect(prepared?.prImages).toBeUndefined();
        expect(ctx.polls()).toBe(0);
    });

    it('stops waiting and builds when the builder reports the push failed', async () => {
        const ctx = setup();
        await ctx.pending();
        await ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'failed', images: [], reason: 'secret_in_image' });
        const prepared = (await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prepared?.prImages).toBeUndefined();
        expect(ctx.outcomes).toEqual(['failed']);
    });

    it('stops waiting when the builder claim ended without telling anyone (a lease sweep): the row is failed and the shard builds', async () => {
        const ctx = setup();
        await ctx.pending();
        ctx.onPoll((n) => {
            if (n === 1) ctx.claims.set('builder', 'terminated');
        });
        const prepared = (await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prepared?.prImages).toBeUndefined();
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('failed');
    });

    it('stops waiting at the cap even when the builder is still alive, and builds', async () => {
        const ctx = setup({ waitMs: 3 * 60_000 });
        await ctx.pending();
        const prepared = (await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prepared?.prImages).toBeUndefined();
        expect(ctx.polls()).toBe(3);
        expect(ctx.outcomes).toEqual(['waited_timeout']);
    });

    it('never takes a digest another org pushed for the same sha', async () => {
        const ctx = setup();
        await ctx.book.startPrImage({ orgId: 'other', environmentId: 'env', prSha: SHA, builderClaim: 'x', expiresAt: '2099-01-01T00:00:00.000Z' });
        await ctx.book.finishPrImage({ orgId: 'other', environmentId: 'env', prSha: SHA, builderClaim: 'x', state: 'ready', images: [image] });
        const prepared = (await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prepared?.prImages).toBeUndefined();
    });
});

// A Run's suite shard asks to wait for the PR image (`awaitPrImage`): the PR side is building it on its own machine, so a shard never
// rebuilds the PR in parallel. A failed image is a refusal with its cause, not a second build (docs/runtime/e2e-suites.md 10.2).
describe('a Run-mode shard that must wait for the PR image', () => {
    const run = { ...ask, awaitPrImage: true };

    it('waits for a builder that has not started yet, then for its image, and boots from the pull', async () => {
        const ctx = setup();
        ctx.onPoll((n) => {
            if (n === 1) void ctx.pending();
            if (n === 3) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'ready', images: [image] });
        });
        const prepared = await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ prImages: [{ fingerprint: image.fingerprint, digest: image.digest }] });
    });

    it('with a no-builder grace (CI mode), is refused no_pr_image once no builder started the image for that long', async () => {
        const ctx = setup({ waitMs: 30 * 60_000 });
        const out = await ctx.service.prepare(session, { ...run, prImageNoBuilderMs: 3 * 60_000 }, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(out).toEqual({ unavailable: 'no_pr_image' });
        expect(ctx.polls()).toBe(3);
    });

    // dev 2026-12-09: a CI suite's builder starts the row in its own prepare, before its claim is written; a sibling 13 ms later
    // read the claim as missing and failed the row builder_ended, so every shard built the PR itself.
    it('waits for a builder whose claim is not written yet, and takes its image', async () => {
        const ctx = setup();
        ctx.claims.delete('builder');
        await ctx.pending();
        ctx.onPoll((n) => {
            if (n === 1) ctx.claims.set('builder', 'bound');
            if (n === 3) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'ready', images: [image] });
        });
        const out = await ctx.service.prepare(session, run, { claimId: 'shard-1', cellId: 'cell-s' });
        expect(out).toMatchObject({ prImages: [{ digest: image.digest }] });
    });

    it('with a no-builder grace, still waits for a build in progress past the grace', async () => {
        const ctx = setup({ waitMs: 30 * 60_000 });
        await ctx.pending();
        ctx.onPoll((n) => {
            if (n === 10) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'ready', images: [image] });
        });
        const out = await ctx.service.prepare(session, { ...run, prImageNoBuilderMs: 3 * 60_000 }, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(out).toMatchObject({ prImages: [{ digest: image.digest }] });
    });

    it('takes an image published late, inside the cap', async () => {
        const ctx = setup({ waitMs: 20 * 60_000 });
        await ctx.pending();
        ctx.onPoll((n) => {
            if (n === 15) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'ready', images: [image] });
        });
        const prepared = await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ prImages: [{ digest: image.digest }] });
        expect(ctx.polls()).toBe(15);
    });

    it('refuses with the cause the moment the push it was waiting on fails, mints no credential and does not build', async () => {
        const ctx = setup();
        await ctx.pending();
        ctx.onPoll((n) => {
            if (n === 1) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'failed', images: [], reason: 'push_failed' });
        });
        const prepared = await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toEqual({ unavailable: 'push_failed' });
        expect(ctx.polls()).toBe(1);
        expect(await ctx.book.grantOf('shard-0')).toBeNull();
    });

    it('logs image_store.pr_image_unavailable with the reason the cell sent and the builder that failed', async () => {
        const ctx = setup();
        await ctx.pending();
        ctx.onPoll((n) => {
            if (n === 1) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'failed', images: [], reason: 'push_failed' });
        });
        await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        const line = ctx.logs.find((l) => l.msg === 'image_store.pr_image_unavailable');
        expect(line?.extra).toMatchObject({ cause: 'push_failed', reason: 'push_failed', builderClaim: 'builder' });
    });

    it('does not believe a push_failed row an earlier attempt of this sha left behind: a new builder restarts it and the shard takes its image', async () => {
        const ctx = setup();
        await ctx.pending();
        await ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'failed', images: [], reason: 'push_failed' });
        ctx.onPoll((n) => {
            if (n === 1) {
                void ctx.book.startPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder2', expiresAt: '2099-01-01T00:00:00.000Z' });
                ctx.claims.set('builder2', 'bound');
            }
            if (n === 2) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder2', state: 'ready', images: [image] });
        });
        const prepared = await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ prImages: [{ digest: image.digest }] });
    });

    it('believes a push_failed row nobody restarts after the grace, not at the cap', async () => {
        const ctx = setup({ waitMs: 20 * 60_000 });
        await ctx.pending();
        await ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'failed', images: [], reason: 'push_failed' });
        expect(await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' })).toEqual({ unavailable: 'push_failed' });
        expect(ctx.polls()).toBeLessThanOrEqual(2);
    });

    it('refuses when the builder ended without an image', async () => {
        const ctx = setup();
        await ctx.pending();
        ctx.claims.set('builder', 'terminated');
        const prepared = await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toEqual({ unavailable: 'builder_ended' });
    });

    it('refuses at the cap when the image never comes', async () => {
        const ctx = setup({ waitMs: 3 * 60_000 });
        await ctx.pending();
        expect(await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' })).toEqual({ unavailable: 'wait_timeout' });
    });

    it('refuses when no PR side ever asked to push, after the cap', async () => {
        const ctx = setup({ waitMs: 2 * 60_000 });
        expect(await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' })).toEqual({ unavailable: 'no_pr_image' });
    });

    it('takes a builder that restarts a row an earlier attempt left failed (builder_ended) instead of refusing on the stale row', async () => {
        const ctx = setup();
        await ctx.pending();
        await ctx.book.failPendingOf('builder', 'builder_ended');
        ctx.onPoll((n) => {
            if (n === 1) {
                void ctx.book.startPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder2', expiresAt: '2099-01-01T00:00:00.000Z' });
                ctx.claims.set('builder2', 'bound');
            }
            if (n === 2) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder2', state: 'ready', images: [image] });
        });
        const prepared = await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ prImages: [{ digest: image.digest }] });
    });

    // dev 2026-12-02: an earlier Run of the sha left the row failed (builder_ended); this Run's PR side waited 18 min for a template
    // rebuild before it could build, and the shards, believing the old row after the grace, refused all 74 specs.
    it('waits past the grace for this Run\'s builder when the builder_ended row was left by an earlier attempt', async () => {
        const ctx = setup({ waitMs: 40 * 60_000 });
        await ctx.pending();
        await ctx.book.failPendingOf('builder', 'builder_ended');
        ctx.onPoll((n) => {
            if (n === 18) {
                void ctx.book.startPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder2', expiresAt: '2099-01-01T00:00:00.000Z' });
                ctx.claims.set('builder2', 'bound');
            }
            if (n === 25) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder2', state: 'ready', images: [image] });
        });
        const prepared = await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ prImages: [{ digest: image.digest }] });
    });

    it('refuses an earlier attempt\'s builder_ended row at the cap, with its cause, when no builder comes', async () => {
        const ctx = setup({ waitMs: 5 * 60_000 });
        await ctx.pending();
        await ctx.book.failPendingOf('builder', 'builder_ended');
        expect(await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' })).toEqual({ unavailable: 'builder_ended' });
        expect(ctx.polls()).toBe(5);
    });

    it('still builds when the PR side built nothing (its images were already in the host)', async () => {
        const ctx = setup();
        await ctx.pending();
        await ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'failed', images: [], reason: 'nothing_built' });
        const prepared = await ctx.service.prepare(session, run, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ grant: expect.anything() });
    });
});

// A failed row is the next builder's to restart, but only a few times per sha per day: a push that keeps failing is not retried forever.
const FAR = '2099-01-01T00:00:00.000Z';
describe('a PR side that asks to push a sha whose image failed', () => {
    const writer = { ...ask, consumer: 'runtime', ref: { side: 'pr' as const, sha: SHA } };
    const bk = { ...session, boundKey: 'run:org/run-1' };
    const failRow = async (ctx: ReturnType<typeof setup>) => {
        await ctx.pending();
        await ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'failed', images: [], reason: 'push_failed' });
    };

    it('restarts the row (failed to pending again) for the new builder claim', async () => {
        const ctx = setup({ start: FAR });
        await failRow(ctx);
        await ctx.service.prepare(bk, writer, { claimId: 'pr-claim', cellId: 'cell-s' });
        expect(await ctx.book.prImage('org', 'env', SHA)).toMatchObject({ state: 'pending', builderClaim: 'pr-claim' });
    });

    it('stops restarting it after 3 attempts in a day, and says so', async () => {
        const ctx = setup({ start: FAR });
        await failRow(ctx);
        for (const id of ['a1', 'a2', 'a3']) {
            await ctx.service.prepare(bk, writer, { claimId: id, cellId: 'cell-s' });
            await ctx.book.failPendingOf(id, 'push_failed');
        }
        await ctx.service.prepare(bk, writer, { claimId: 'a4', cellId: 'cell-s' });
        expect(await ctx.book.prImage('org', 'env', SHA)).toMatchObject({ state: 'failed', builderClaim: 'a3' });
        expect(ctx.logs.some((l) => l.msg === 'image_store.pr_image_retry_exhausted')).toBe(true);
    });

    // 2026-11-30: a sha whose earlier builders died with their Runs (builder_ended) had spent its 3 attempts, and the next
    // Run's shards ran nothing. A builder that ended without a word is the platform's failure: it does not spend the
    // PR's attempts, up to an absolute ceiling.
    it("restarts a row whose builders ended without a word past 3 attempts, up to the absolute ceiling", async () => {
        const ctx = setup({ start: FAR });
        await failRow(ctx);
        const ids = Array.from({ length: PR_IMAGE_MAX_ATTEMPTS_ABSOLUTE }, (_, i) => `b${i + 1}`);
        for (const id of ids) {
            await ctx.service.prepare(bk, writer, { claimId: id, cellId: 'cell-s' });
            expect(await ctx.book.prImage('org', 'env', SHA)).toMatchObject({ state: 'pending', builderClaim: id });
            await ctx.book.failPendingOf(id, 'builder_ended');
        }
        await ctx.service.prepare(bk, writer, { claimId: 'over', cellId: 'cell-s' });
        expect(await ctx.book.prImage('org', 'env', SHA)).toMatchObject({ state: 'failed', builderClaim: ids.at(-1) });
        expect(ctx.logs.some((l) => l.msg === 'image_store.pr_image_retry_exhausted')).toBe(true);
    });
});

// dev 2026-12-09: a CI-mode suite (no Proof Run beside it) had no claim allowed to push: the builder shard got pr:r, no PR image row
// was ever started, and its 19 siblings waited the suite's whole 30 min deadline for it ("no_pr_image").
describe("a CI suite's builder shard", () => {
    it('is granted the push, starts the PR image row, and its siblings take the image it pushes', async () => {
        const ctx = setup({ start: FAR });
        const builder = (await ctx.service.prepare(session, { ...ask, buildsPrImage: true }, { claimId: 'builder', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(builder?.grant.repos.find((r) => r.scope === 'pr')).toMatchObject({ pull: true, push: true });
        expect(await ctx.book.prImage('org', 'env', SHA)).toMatchObject({ state: 'pending', builderClaim: 'builder' });
        ctx.onPoll((n) => {
            if (n === 1) void ctx.service.onPushed({ claimId: 'builder', orgId: 'org', environmentId: 'env' } as never, { status: 'ok', images: [image] });
        });
        const sibling = (await ctx.service.prepare({ ...session, boundKey: 'suite:org/s1/1' }, { ...ask, awaitPrImage: true }, { claimId: 'shard-1', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(sibling?.prImages).toEqual([{ fingerprint: image.fingerprint, digest: image.digest }]);
        expect(sibling?.grant.repos.find((r) => r.scope === 'pr')).toMatchObject({ push: false });
    });
});

describe('the push result the cell reports', () => {
    it('logs the reason the cell sent when the push failed', async () => {
        const ctx = setup({ start: FAR });
        const writer = { ...ask, consumer: 'runtime', ref: { side: 'pr' as const, sha: SHA } };
        await ctx.service.prepare({ ...session, boundKey: 'run:org/run-1' }, writer, { claimId: 'pr-claim', cellId: 'cell-s' });
        const claim = { claimId: 'pr-claim', orgId: 'org', environmentId: 'env' } as never;
        expect(await ctx.service.onPushed(claim, { status: 'failed', images: [], reason: 'push_failed' })).toBe('recorded');
        const line = ctx.logs.find((l) => l.msg === 'image_store.pr_image_failed');
        expect(line?.extra).toMatchObject({ reason: 'push_failed', claimId: 'pr-claim' });
    });
});

// dev 2026-11-30: a Run's PR side was released with its ~11 min image push still running; the claim's end failed the row
// `builder_ended`, the shards were refused and all 74 specs were not_run.
describe('a builder claim that ends while its PR image push may still run', () => {
    const writer = { ...ask, consumer: 'runtime', ref: { side: 'pr' as const, sha: SHA } };
    const bk = { ...session, boundKey: 'run:org/run-1' };
    const released = async (over: { readyAt?: boolean } = {}) => {
        const ctx = setup({ start: FAR, waitMs: 40 * 60_000 });
        await ctx.service.prepare(bk, writer, { claimId: 'builder', cellId: 'cell-s' });
        if (over.readyAt !== false) ctx.readyAt.set('builder', new Date(ctx.now()).toISOString());
        ctx.claims.set('builder', 'released');
        ctx.releasedAt.set('builder', new Date(ctx.now()).toISOString());
        return ctx;
    };

    it('keeps the row pending and its credential valid after a release that followed a successful boot', async () => {
        const ctx = await released();
        await ctx.service.onClaimEnded('builder');
        expect(await ctx.book.prImage('org', 'env', SHA)).toMatchObject({ state: 'pending', builderClaim: 'builder' });
        expect(await ctx.book.grantOf('builder')).not.toBeNull();
    });

    it('becomes ready when image.pushed arrives after the release, and the shard takes the digest', async () => {
        const ctx = await released();
        await ctx.service.onClaimEnded('builder');
        ctx.onPoll((n) => {
            if (n === 3) void ctx.service.onPushed({ claimId: 'builder', orgId: 'org', environmentId: 'env' } as never, { status: 'ok', images: [image] });
        });
        const prepared = (await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prepared?.prImages).toEqual([{ fingerprint: image.fingerprint, digest: image.digest }]);
        expect(ctx.outcomes).toContain('waited_ready');
    });

    it('fails the row once the hold after the release passes, and revokes the credential', async () => {
        const ctx = await released();
        await ctx.service.onClaimEnded('builder');
        const prepared = await ctx.service.prepare(session, { ...ask, awaitPrImage: true }, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ unavailable: 'builder_ended' });
        expect(ctx.now() - Date.parse(ctx.releasedAt.get('builder')!)).toBeGreaterThanOrEqual(PR_IMAGE_PUSH_HOLD_MS);
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('failed');
        expect(await ctx.book.grantOf('builder')).toBeNull();
    });

    it('fails at once a builder that ended without a build (its boot never finished)', async () => {
        const ctx = await released({ readyAt: false });
        await ctx.service.onClaimEnded('builder');
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('failed');
        expect(await ctx.book.grantOf('builder')).toBeNull();
    });

    it('fails at once a builder whose claim failed, even one that had been ready', async () => {
        const ctx = await released();
        ctx.claims.set('builder', 'failed');
        await ctx.service.onClaimEnded('builder');
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('failed');
    });
});

describe('the hold of a released builder (review follow-ups)', () => {
    const writer = { ...ask, consumer: 'runtime', ref: { side: 'pr' as const, sha: SHA } };
    const bk = { ...session, boundKey: 'run:org/run-1' };
    const releasedBuilder = async (stamp: { releasedAt: boolean } = { releasedAt: true }) => {
        const ctx = setup({ start: FAR });
        await ctx.service.prepare(bk, writer, { claimId: 'builder', cellId: 'cell-s' });
        ctx.readyAt.set('builder', new Date(ctx.now()).toISOString());
        ctx.claims.set('builder', 'released');
        if (stamp.releasedAt) ctx.releasedAt.set('builder', new Date(ctx.now()).toISOString());
        return ctx;
    };

    it('renews the PR pusher credential for at least the hold, whatever the pool token life is, so a push after the release is not refused', async () => {
        const ctx = await releasedBuilder();
        const grant = await ctx.service.renewal({ claimId: 'builder' }, bk);
        expect((Date.parse(grant!.expiresAt) - ctx.now()) / 1000).toBeGreaterThanOrEqual(PR_IMAGE_PUSH_HOLD_MS / 1000);
    });

    it('keeps the short renewal for a claim that cannot push', async () => {
        const ctx = setup({ start: FAR });
        await ctx.service.prepare({ ...session, boundKey: 'run:org/run-1' }, { ...ask, consumer: 'runtime', ref: { side: 'base' as const, sha: SHA } }, { claimId: 'base', cellId: 'cell-s' });
        const grant = await ctx.service.renewal({ claimId: 'base' }, bk);
        expect((Date.parse(grant!.expiresAt) - ctx.now()) / 1000).toBeLessThan(PR_IMAGE_PUSH_HOLD_MS / 1000);
    });

    it('a sweep ends a held builder at the end of the hold with no shard waiting: grant revoked, row failed', async () => {
        const ctx = await releasedBuilder();
        await ctx.service.onClaimEnded('builder');
        await ctx.service.sweepHeldBuilders();
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('pending');
        expect(await ctx.book.grantOf('builder')).not.toBeNull();
        ctx.advance(PR_IMAGE_PUSH_HOLD_MS + 1);
        await ctx.service.sweepHeldBuilders();
        expect((await ctx.book.prImage('org', 'env', SHA))).toMatchObject({ state: 'failed', reason: 'builder_ended' });
        expect(await ctx.book.grantOf('builder')).toBeNull();
    });

    it('the sweep leaves a pending row whose builder is still live', async () => {
        const ctx = setup({ start: FAR });
        await ctx.pending();
        ctx.advance(PR_IMAGE_PUSH_HOLD_MS * 4);
        await ctx.service.sweepHeldBuilders();
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('pending');
    });

    it('a released builder with no release time is not held', async () => {
        const ctx = await releasedBuilder({ releasedAt: false });
        await ctx.service.onClaimEnded('builder');
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('failed');
    });
});

// The PR side's push credential lives 10 minutes by default and its build takes longer: the hub renews it while the claim boots,
// because the owner's claim.renew only reaches a bound claim (e2ac9ffd: renewals 0, the push found the token expired, push_failed).
describe('the credential of a claim that is still booting', () => {
    afterEach(() => jest.useRealTimers());

    it('is renewed on a timer until the claim is ready, and not after', async () => {
        jest.useFakeTimers();
        const ctx = setup();
        const writer = { ...ask, consumer: 'runtime', ref: { side: 'pr' as const, sha: SHA } };
        const bk = { ...session, boundKey: 'run:org/run-1' };
        const prepared = (await ctx.service.prepare(bk, writer, { claimId: 'pr-claim', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prepared?.grant).toBeDefined();
        const sent: unknown[] = [];
        const stop = ctx.service.keepFresh('pr-claim', bk, async (g) => void sent.push(g));
        await jest.advanceTimersByTimeAsync(5 * 60_000 + 1);
        const whileBooting = sent.length;
        expect(whileBooting).toBeGreaterThanOrEqual(2);
        stop();
        await jest.advanceTimersByTimeAsync(10 * 60_000);
        expect(sent.length).toBe(whileBooting);
        expect((await ctx.book.grantOf('pr-claim'))?.renewals).toBe(whileBooting);
    });
});

// dev 2026-11-28: BuildKit reads the token once; a 10 min token minted at the start of a 39 min template build was
// expired by its cache export (401), so no cache was ever stored and every PR built cold.
describe('the first credential of a claim that builds', () => {
    const at = Date.parse('2026-11-27T12:00:00.000Z');
    const ttlOf = (p: PreparedImageStore | undefined) => (Date.parse(p!.grant.expiresAt) - at) / 1000;

    it("outlives a template setup's whole boot and the export after it", async () => {
        const ctx = setup();
        const template: CellSession = { ...session, boundKey: 'template:org/env' };
        const prepared = (await ctx.service.prepare(template, { organizationId: 'org', environmentId: 'env', consumer: 'setup', ref: { side: 'setup', sha: SHA } }, { claimId: 'tpl', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(ttlOf(prepared)).toBeGreaterThanOrEqual(74 * 60);
        expect(ttlOf(prepared)).toBeLessThanOrEqual(MAX_BOOT_GRANT_TTL_SECONDS);
    });

    it("lasts a Run PR side's build wait, and never less than the pool's token life", () => {
        expect(bootGrantTtlSeconds(600, { consumer: 'runtime', ref: { side: 'pr', sha: SHA } })).toBe((30 + 10) * 60);
        expect(bootGrantTtlSeconds(600, { consumer: 'suite', ref: { side: 'pr', sha: SHA } })).toBe((45 + 10) * 60);
        expect(bootGrantTtlSeconds(900, { consumer: 'runtime', ref: { side: 'base', sha: SHA } })).toBe((15 + 10) * 60);
    });
});


// A Run's PR claim for a sha whose image is already ready pulls it instead of rebuilding and re-pushing 8 GB the hub would ignore.
describe('a Run PR claim for a sha whose PR image is already ready', () => {
    const writer = { ...ask, consumer: 'runtime' };
    const bk = { ...session, boundKey: 'run:org/run-1' };
    const prRepo = (p: PreparedImageStore | undefined) => p?.grant.repos.find((r) => r.scope === 'pr');
    const ready = async (ctx: ReturnType<typeof setup>) => {
        await ctx.pending();
        await ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'ready', images: [image] });
    };

    it('gets pr read only, the row\'s images, and does not restart the row', async () => {
        const ctx = setup({ start: FAR });
        await ready(ctx);
        const start = jest.spyOn(ctx.book, 'startPrImage');
        const prepared = (await ctx.service.prepare(bk, writer, { claimId: 'pr-claim', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prRepo(prepared)).toMatchObject({ pull: true, push: false });
        expect(prepared?.prImages).toEqual([{ fingerprint: image.fingerprint, digest: image.digest }]);
        expect(start).not.toHaveBeenCalled();
        expect(await ctx.book.prImage('org', 'env', SHA)).toMatchObject({ state: 'ready', builderClaim: 'builder' });
    });

    it.each(['absent', 'pending', 'failed'])('keeps pr read-write and starts the row once when it is %s', async (kind) => {
        const ctx = setup({ start: FAR });
        if (kind !== 'absent') await ctx.pending();
        if (kind === 'failed') await ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'failed', images: [], reason: 'push_failed' });
        const start = jest.spyOn(ctx.book, 'startPrImage');
        const prepared = (await ctx.service.prepare(bk, writer, { claimId: 'pr-claim', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prRepo(prepared)).toMatchObject({ pull: true, push: true });
        expect(prepared?.prImages).toBeUndefined();
        expect(start).toHaveBeenCalledTimes(1);
    });

    it('leaves the suite shard path as it was: pr read, the row\'s images', async () => {
        const ctx = setup({ start: FAR });
        await ready(ctx);
        const prepared = (await ctx.service.prepare(session, ask, { claimId: 'shard-0', cellId: 'cell-s' })) as PreparedImageStore | undefined;
        expect(prRepo(prepared)).toMatchObject({ pull: true, push: false });
        expect(prepared?.prImages).toEqual([{ fingerprint: image.fingerprint, digest: image.digest }]);
    });
});

// The wait for the PR image is bounded by the suite that asks (prImageDeadlineAt), not by a fixed cap counted from the shard's own acquire:
// dev 2026-12-02 had 6 suites fail wait_timeout with the image row still pending after 30 min while their builders were booting or pushing.
describe('a Run-mode shard waits for the PR image while it can still arrive', () => {
    const readyBy = (ctx: ReturnType<typeof setup>, n: number) =>
        ctx.onPoll((p) => {
            if (p === n) void ctx.book.finishPrImage({ orgId: 'org', environmentId: 'env', prSha: SHA, builderClaim: 'builder', state: 'ready', images: [image] });
        });

    it('goes past the hub cap while the suite has time: the image that comes at minute 40 is taken', async () => {
        const ctx = setup({ waitMs: 10 * 60_000 });
        await ctx.pending();
        readyBy(ctx, 40);
        const deadline = ctx.now() + 60 * 60_000;
        const prepared = await ctx.service.prepare(session, { ...ask, awaitPrImage: true, prImageDeadlineAt: deadline }, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ prImages: [{ digest: image.digest }] });
        expect(ctx.polls()).toBe(40);
    });

    it('stops at the suite deadline with wait_timeout when the builder is still booting', async () => {
        const ctx = setup({ waitMs: 60 * 60_000 });
        await ctx.pending();
        const prepared = await ctx.service.prepare(session, { ...ask, awaitPrImage: true, prImageDeadlineAt: ctx.now() + 7 * 60_000 }, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toEqual({ unavailable: 'wait_timeout' });
        expect(ctx.polls()).toBe(7);
    });

    it('keeps waiting on a released builder inside its hold, past the hub cap', async () => {
        const ctx = setup({ start: FAR, waitMs: 5 * 60_000 });
        await ctx.service.prepare({ ...session, boundKey: 'run:org/run-1' }, { ...ask, consumer: 'runtime' }, { claimId: 'builder', cellId: 'cell-s' });
        ctx.readyAt.set('builder', new Date(ctx.now()).toISOString());
        ctx.claims.set('builder', 'released');
        ctx.releasedAt.set('builder', new Date(ctx.now()).toISOString());
        readyBy(ctx, 12);
        const prepared = await ctx.service.prepare(session, { ...ask, awaitPrImage: true, prImageDeadlineAt: ctx.now() + 60 * 60_000 }, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toMatchObject({ prImages: [{ digest: image.digest }] });
    });

    it('stops at once when the builder is gone and no hold remains, whatever time the suite has left', async () => {
        const ctx = setup({ waitMs: 60 * 60_000 });
        await ctx.pending();
        ctx.claims.set('builder', 'failed');
        const prepared = await ctx.service.prepare(session, { ...ask, awaitPrImage: true, prImageDeadlineAt: ctx.now() + 60 * 60_000 }, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toEqual({ unavailable: 'builder_ended' });
        expect(ctx.polls()).toBe(0);
    });

    it('a deadline never lengthens the wait past the suite stage hard bound', async () => {
        const ctx = setup({ waitMs: 60_000 });
        await ctx.pending();
        const prepared = await ctx.service.prepare(session, { ...ask, awaitPrImage: true, prImageDeadlineAt: ctx.now() + 10 * 24 * 3_600_000 }, { claimId: 'shard-0', cellId: 'cell-s' });
        expect(prepared).toEqual({ unavailable: 'wait_timeout' });
        expect(ctx.polls()).toBe(RUNTIME_LIMITS.suiteStageHardMs / 60_000);
    });
});

describe('the push credential of a released builder while its hold lasts', () => {
    const released = async () => {
        const ctx = setup({ start: FAR });
        await ctx.service.prepare({ ...session, boundKey: 'run:org/run-1' }, { ...ask, consumer: 'runtime' }, { claimId: 'builder', cellId: 'cell-s' });
        ctx.readyAt.set('builder', new Date(ctx.now()).toISOString());
        ctx.claims.set('builder', 'released');
        ctx.releasedAt.set('builder', new Date(ctx.now()).toISOString());
        const rec = (await ctx.book.grantOf('builder'))!;
        // The last renewal came before the release and ends 5 minutes after it: inside the 25 min hold.
        await ctx.book.recordGrant({ ...rec, expiresAt: new Date(ctx.now() + 5 * 60_000).toISOString() });
        return ctx;
    };

    it('is renewed by the sweep, for the rest of the hold, and sent to the cell', async () => {
        const ctx = await released();
        const sent: { cellId: string; claimId: string; expiresAt: string }[] = [];
        ctx.advance(4 * 60_000);
        await ctx.service.sweepHeldBuilders(async (cellId, claimId, grant) => void sent.push({ cellId, claimId, expiresAt: grant.expiresAt }));
        expect(sent).toHaveLength(1);
        expect(sent[0]).toMatchObject({ cellId: 'cell-s', claimId: 'builder' });
        expect(Date.parse(sent[0].expiresAt)).toBeGreaterThanOrEqual(Date.parse(ctx.releasedAt.get('builder')!) + PR_IMAGE_PUSH_HOLD_MS);
        // Covered now: the next sweep sends nothing, and the row is still pending.
        await ctx.service.sweepHeldBuilders(async (cellId, claimId, grant) => void sent.push({ cellId, claimId, expiresAt: grant.expiresAt }));
        expect(sent).toHaveLength(1);
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('pending');
    });

    it('is not renewed once the hold has passed: the row fails and the credential is revoked', async () => {
        const ctx = await released();
        ctx.advance(PR_IMAGE_PUSH_HOLD_MS + 1);
        const send = jest.fn();
        await ctx.service.sweepHeldBuilders(send);
        expect(send).not.toHaveBeenCalled();
        expect((await ctx.book.prImage('org', 'env', SHA))?.state).toBe('failed');
    });
});
