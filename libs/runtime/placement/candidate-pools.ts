import { createHash } from 'node:crypto';

import { type IsolationMinimum, isolationSatisfies } from '@libs/runtime/contracts/isolation';
import { DEFAULT_MACHINE_SIZE_PRESET, presetOfSize, runnableShapesOf, shapeFor, type MachineSize, type MachineSizePreset } from '@libs/runtime/contracts/machine-size';

// Which pools may take a claim, in order (docs/runtime/host-providers.md §6.2).
// Pure: the worker's cell directory reads the pool rows and runs this inside
// its reservation. Placement never calls a provider: when the first pool is a
// perRun one with no host for the Run (or the setup, or the suite shard), the
// directory records demand and the fleet makes the host.

/** A pool as placement reads it: runtime_host_pools spec and status, flattened. */
export interface PoolView {
    poolId: string;
    /** 'kodus' or 'org:<organizationId>'. */
    scope: string;
    provider: string;
    lifecycle: 'perRun' | 'pooled';
    weight: number;
    labels: { isolation?: 'vm' | 'microvm' | 'sandboxed-container' };
    /** Absent: every org the scope admits. */
    allowOrgs?: string[];
    cordoned: boolean;
    /** The controller's word: false while its breaker is open or its start budget is spent. */
    scalable: boolean;
    /**
     * Not scalable now only for a reason that ends by itself (breaker open, start budget spent): still a candidate, and a Run
     * placed on it waits as a demand until the fleet can start its host, instead of finding no cell.
     */
    recovering?: boolean;
    /** The hosts of the pool's class the provider account holds awake at once (the controller's word); absent: no limit known. */
    maxHosts?: number;
    /**
     * The machine size preset one host of the pool is (its VM shape: agent37 4x8 is small, 4x16 medium, 8x32 large, 8x64
     * xlarge; `presetOfAgent37Size`). A sized claim goes only to a perRun pool of its preset. Absent: the pool's shape is not
     * known (a fake or a pooled pool), and it takes any size, as before.
     */
    serves?: MachineSizePreset;
}

export interface PlacementAsk {
    organizationId: string;
    /** 'runtime' (a Run's side), 'setup', 'sandbox', ... */
    consumer: string;
    runId?: string;
    /** A suite shard (consumer 'suite'): the suite run and the shard's index, which together name its host. */
    suiteRunId?: string;
    shard?: number;
    /** An environment's own setup (consumer 'setup'): its key names the perRun host bound to that setup. */
    setupKey?: string;
    /** One start of a preview (consumer 'preview'): it names the perRun host bound to that start. */
    previewStart?: PreviewStart;
    isolation?: IsolationMinimum;
    /** A Run's side (consumer 'runtime'): which side is placed; each side has a host of its own (`run:<org>/<run>/<side>`). */
    side?: RunSide;
    /**
     * The machine size the claim asks (the environment's size): it picks the VM shape, so only perRun pools that serve its
     * preset (`presetOfSize`, the smallest preset that holds it) are candidates. Absent: any shape, as before.
     */
    size?: MachineSize;
}

/**
 * 'cold': the base built cold from the recipe to confirm a PR's boot failure (run-orchestrator confirmedByColdBase). On a
 * pair that does not fit one host it has a host of its own: the base's is full with the base claim, and the PR's is
 * retiring once the PR's claim failed (a perRun host is made for a key once, never again).
 */
export type RunSide = 'base' | 'pr' | 'cold';

export interface Placement {
    /** Pool ids, best first. */
    pools: string[];
    /** Which of them make one host per Run (the directory reserves only the Run's bound cell there). */
    perRun: string[];
    /** The key a perRun host's cell is bound to: present when a perRun pool is a candidate. */
    boundKey?: string;
    /** A Run placed on a perRun pool: each side has its own bound key (run:<org>/<run>/<side>), so two sides never share a VM. */
    splitSides?: boolean;
    /**
     * The claim's size names a preset (or none, above the largest) that no perRun pool the org may use serves, while some
     * serve other presets: nothing is placed, and the claim is refused `size_unavailable` rather than put on another shape.
     */
    sizeUnserved?: boolean;
    /**
     * No perRun pool runs the claim's own shape, so it goes to the smallest larger shape a pool runs (a rollout before the
     * pools of every shape exist): `from` is the preset asked, `to` the shape it runs on. The directories log it
     * (`placement.size_upsized`).
     */
    upsized?: { from: MachineSizePreset; to: MachineSizePreset };
}

/** The key that binds a perRun host to one side of one Run of one org, for a pair that does not fit one host. */
export const boundKeyOfRunSide = (organizationId: string, runId: string, side: RunSide) => `run:${organizationId}/${runId}/${side}`;

/** The key that binds a perRun host to one Run of one org. */
export const boundKeyOfRun = (organizationId: string, runId: string) => `run:${organizationId}/${runId}`;

/** One start of a preview (opened, or woken after its idle stop): each has a claim, and on a perRun pool a host, of its own. */
export interface PreviewStart {
    previewId: string;
    start: number;
}

/**
 * The key that binds a perRun host to one start of a preview: a Run's whole-Run key with `<previewId>.<start>` in the Run's
 * place, so the hub and every cell already in service take it. Per start, never per preview: a key makes one host once
 * (as `boundKeyOfSetup`). A preview id (`prv_...`) is never a Run's id, so no Run shares the host.
 */
export const boundKeyOfPreview = (organizationId: string, p: PreviewStart) => boundKeyOfRun(organizationId, `${p.previewId}.${p.start}`);

/** The keys `boundKeyOfPreview` makes, for the fleet (TypeScript and Postgres read it alike). */
export const PREVIEW_HOST_KEY_PATTERN = '^run:[^/]+/prv_[a-z2-7]{26}[.][0-9]+$';
const PREVIEW_HOST_KEY = new RegExp(PREVIEW_HOST_KEY_PATTERN);

/** Whether the key is a preview's host: it takes the room only after every Run, setup and suite (docs/runtime/preview-urls.md). */
export const isPreviewHostKey = (key: string) => PREVIEW_HOST_KEY.test(key);

/** Whether the key is a Run's host (whole, or one side): never a preview's, which has the same shape. */
export const isRunHostKey = (key: string) => key.startsWith('run:') && !isPreviewHostKey(key);

/** The key that binds a template's setup host to one environment of one org (docs/runtime/host-providers.md §8.2): it receives only that environment's setup. */
export const boundKeyOfTemplate = (organizationId: string, environmentId: string) => `template:${organizationId}/${environmentId}`;

/**
 * The key that binds a perRun host to one setup of an environment (not a template build): the setup's own boot and
 * Kody's repair boots, which share the setup's key, use that host and its build cache; the next setup gets a host of its
 * own. Per setup, never per environment: the host id and its workflow are derived from the key, so a key reused by the
 * next setup would find the previous host's demand row and never start a host. The setup key is hashed so the bound key
 * stays short and has no character the cell's key pattern refuses.
 */
export const boundKeyOfSetup = (organizationId: string, setupKey: string) =>
    `setup:${organizationId}/${createHash('sha256').update(setupKey).digest('hex').slice(0, 32)}`;

/** The key that binds a perRun host to one shard of one suite run of one org (docs/runtime/e2e-suites.md section 5). */
export const boundKeyOfSuite = (organizationId: string, suiteRunId: string, shard: number) => `suite:${organizationId}/${suiteRunId}/${shard}`;

/**
 * The suite run and shard a `suite:<org>/<suiteRun>/<shard>` key names, only for the claim's own org and a
 * non-negative integer shard. Anything else (a Run's or a template's key, another org's, malformed) is null.
 */
export function suiteKeyOf(organizationId: string, key: string | undefined): { suiteRunId: string; shard: number } | null {
    if (!key) return null;
    const prefix = `suite:${organizationId}/`;
    if (!key.startsWith(prefix)) return null;
    const m = /^([^/\s]{1,128})\/(\d{1,3})$/.exec(key.slice(prefix.length));
    return m ? { suiteRunId: m[1], shard: Number(m[2]) } : null;
}

/**
 * The pools the claim may use, in order: the org's own first, then by weight, then by id. null: no pool a
 * controller drives admits the claim, so placement is what it was before pools (every connected cell the org
 * may use), which keeps static-only installs, self-hosted and hybrid orgs exactly as they are.
 */
export function candidatePools(pools: readonly PoolView[], ask: PlacementAsk): Placement | null {
    const own = `org:${ask.organizationId}`;
    const suiteBound = ask.consumer === 'suite' && !!ask.suiteRunId && ask.shard !== undefined;
    // An environment's own setup gets its own host too: with only perRun pools there is no other machine to run it on.
    const setupBound = ask.consumer === 'setup' && !!ask.setupKey;
    const previewBound = ask.consumer === 'preview' && !!ask.previewStart;
    const runBound = (ask.consumer === 'runtime' && !!ask.runId) || suiteBound || setupBound || previewBound;
    const admitted = pools.filter((p) => (p.scope === own || (p.scope === 'kodus' && (!p.allowOrgs || p.allowOrgs.includes(ask.organizationId)))) && !p.cordoned);
    // The size picks the VM shape (shapeOfAsk): a perRun pool of another shape never takes the claim (a small Run never pays a
    // 32 GB host, and a large one never lands where its cell cannot grant it). A pool of unknown shape takes any size.
    const shape = runBound ? shapeOfAsk(admitted, ask) : undefined;
    const preset = shape?.runsOn;
    const shaped = (p: PoolView) => p.lifecycle !== 'perRun' || !runBound || shape === undefined || p.serves === undefined || p.serves === preset;
    const usable = admitted.filter(
        (p) =>
            (p.scalable || p.recovering === true) &&
            (p.lifecycle !== 'perRun' || runBound) &&
            shaped(p) &&
            (!ask.isolation || !p.labels.isolation || isolationSatisfies(p.labels.isolation, ask.isolation)),
    );
    if (!usable.some((p) => p.provider !== 'static')) {
        // No pool of the claim's shape nor of a larger one, while the org may use pools of other shapes: said, never placed on a smaller shape.
        const unserved = !!shape && shape.runsOn === null && !admitted.some((p) => p.lifecycle === 'perRun' && shaped(p));
        if (unserved && !usable.length) return { pools: [], perRun: [], sizeUnserved: true };
        return null;
    }
    const ordered = [...usable].sort((a, b) => Number(b.scope === own) - Number(a.scope === own) || b.weight - a.weight || a.poolId.localeCompare(b.poolId));
    const perRunPools = ordered.filter((p) => p.lifecycle === 'perRun');
    const perRun = perRunPools.map((p) => p.poolId);
    // A Run placed on a perRun pool gets a host per side, always: the size is one VM, and the PR's code never shares a
    // machine with the base it is compared to.
    const first = perRunPools[0];
    const splitSides = ask.consumer === 'runtime' && !!ask.runId && !!first && ordered[0] === first;
    return {
        pools: ordered.map((p) => p.poolId),
        perRun,
        ...(perRun.length ? { boundKey: boundKeyOf(ask, suiteBound, setupBound, splitSides) } : {}),
        ...(splitSides ? { splitSides } : {}),
        ...(shape?.asked && shape.runsOn && shape.runsOn !== shape.asked && perRunPools.some((p) => p.serves === shape.runsOn) ? { upsized: { from: shape.asked, to: shape.runsOn } } : {}),
    };
}

/**
 * The VM shape a run-bound claim goes to (contracts/machine-size.ts shapeFor): the preset its size names (`presetOfSize`, the
 * smallest that holds it; no size, a record written before sizes, is the default preset S), on the shapes the org's perRun
 * pools run (`runnableShapesOf`: an account that cannot hold a Run's two VMs runs none). Its own shape when a pool runs it;
 * else the smallest larger one (`runsOn` above `asked`: an upsize, which the directories log as `placement.size_upsized`); null
 * when none as large is run. The rule is decided on the pools the org may use, scalable or not, so a breaker open on a pool
 * never moves an environment to another shape. Undefined: no pool of a known shape, so any shape takes it, as before shapes.
 */
function shapeOfAsk(admitted: readonly PoolView[], ask: PlacementAsk): { asked: MachineSizePreset | null; runsOn: MachineSizePreset | null } | undefined {
    const perRun = admitted.filter((p) => p.lifecycle === 'perRun');
    if (!perRun.some((p) => p.serves !== undefined)) return undefined;
    const asked = ask.size ? presetOfSize(ask.size) : DEFAULT_MACHINE_SIZE_PRESET;
    return { asked, runsOn: shapeFor(asked, runnableShapesOf(perRun)) };
}

function boundKeyOf(ask: PlacementAsk, suiteBound: boolean, setupBound: boolean, splitSides = false): string {
    if (suiteBound) return boundKeyOfSuite(ask.organizationId, ask.suiteRunId!, ask.shard!);
    if (setupBound) return boundKeyOfSetup(ask.organizationId, ask.setupKey!);
    if (ask.consumer === 'preview') return boundKeyOfPreview(ask.organizationId, ask.previewStart!);
    if (splitSides && ask.side) return boundKeyOfRunSide(ask.organizationId, ask.runId!, ask.side);
    return boundKeyOfRun(ask.organizationId, ask.runId!);
}

/**
 * The template key a setup claim may carry (docs/runtime/host-providers.md §8.2): only `template:<org>/<env>` of
 * the claim's own org. Anything else (a Run's key, another org's template, malformed) is not a template setup.
 */
export function templateSetupKey(organizationId: string, key: string | undefined): string | null {
    if (!key) return null;
    const prefix = `template:${organizationId}/`;
    return key.startsWith(prefix) && key.length > prefix.length && !key.slice(prefix.length).includes('/') ? key : null;
}

/** The host a setup's claim has to itself: a template build's (its template key), else the environment's own setup's. */
export function setupHostKey(organizationId: string, boundKey: string | undefined, setupKey: string | undefined): string | null {
    if (boundKey) return templateSetupKey(organizationId, boundKey);
    return setupKey ? boundKeyOfSetup(organizationId, setupKey) : null;
}

/**
 * The setup host a template build's setup was made for: its command key is `template:<org>/<env>:<hostId>`
 * (the fleet's `templateSetupCommandKey`). Null for any other key. A template setup runs only on that host: the
 * host's token is bound to the environment, so a later build's host carries the same bound key, and a setup that
 * outlived its own build (its host destroyed, its template failed) would otherwise take the new build's host.
 */
export function templateSetupHostOf(organizationId: string, setupKey: string | undefined): string | null {
    if (!setupKey) return null;
    const prefix = `template:${organizationId}/`;
    if (!setupKey.startsWith(prefix)) return null;
    const rest = setupKey.slice(prefix.length);
    const at = rest.indexOf(':');
    if (at <= 0 || rest.slice(0, at).includes('/')) return null;
    const hostId = rest.slice(at + 1);
    return /^[A-Za-z0-9_-]{1,128}$/.test(hostId) ? hostId : null;
}
