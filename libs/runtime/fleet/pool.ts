import { createHash } from 'crypto';

import { z } from 'zod';

import type { MachineSizePreset } from '@libs/runtime/contracts/machine-size';

import { ImageStoreConfigSchema } from './image-store';

// Host pools and host classes (docs/runtime/host-providers.md §5.1). A pool is
// what placement and the controller read; its class is what only the provider
// reads. A stored pool carries its class resolved (runtime-fleet `apply`), so
// one row says everything about the hosts it makes.

export const PROVIDER_KINDS = ['static', 'fake', 'agent37', 'aws', 'baremetal'] as const;
export type ProviderKind = (typeof PROVIDER_KINDS)[number];

/**
 * perRun: one host per Run, created when the Run asks for room and deleted when it is done (the agent37 profile).
 * pooled: long-lived hosts shared by Runs (static pools today; warm and consolidation later, not built).
 */
export const POOL_LIFECYCLES = ['perRun', 'pooled'] as const;
export const PoolLifecycleSchema = z.enum(POOL_LIFECYCLES);
export type PoolLifecycle = z.infer<typeof PoolLifecycleSchema>;

const Slug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,62}$/, 'a lowercase slug of at most 63 characters');
const Scope = z.union([z.literal('kodus'), z.string().regex(/^org:[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/, 'org:<organizationId>')]);
const LabelValue = z.string().min(1).max(64);

/** Labels from a closed set: what placement and residency match on. */
export const PoolLabelsSchema = z.strictObject({
    region: LabelValue.optional(),
    residency: z.enum(['eu', 'us', 'any']).optional(),
    kvm: z.enum(['true', 'false']).optional(),
    backend: z.enum(['microvm', 'docker-gvisor', 'any']).optional(),
    isolation: z.enum(['vm', 'microvm', 'sandboxed-container']).optional(),
    arch: z.enum(['x86_64', 'arm64']).optional(),
    tenancy: z.enum(['run', 'org', 'shared']).optional(),
    cost: z.enum(['low', 'medium', 'high']).optional(),
});

/** A cell base (§8.2): a kodus-cell-<release>-<backend> image of at most 63 characters, never an environment template. */
const CellBase = z
    .string()
    .regex(/^kodus-cell-[a-z0-9][a-z0-9-]{0,51}$/, 'a cell base is a kodus-cell-<release>-<backend> saved snapshot of at most 63 characters, never an environment template');

/** An agent37 allow entry: a domain or `*.domain` (lowercase), an IPv4 address or an IPv4 CIDR range (agent37 takes no IPv6). */
export const AGENT37_NETWORK_ENTRY = /^(?:(?:\*\.)?(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+|\d{1,3}(?:\.\d{1,3}){3}(?:\/\d{1,2})?)$/;

/** agent37 VM shapes (vCPU x GB of memory), www.agent37.com/docs/agents-api/vm-instances (read 2026-12-22). */
export const AGENT37_SIZES = ['4x8', '4x16', '4x32', '8x32', '8x64'] as const;

/**
 * The machine size preset each agent37 VM shape is (contracts/machine-size.ts): the environment's size IS the VM, so a perRun
 * pool of class 8x32 serves the large environments and only them (placement, `PoolView.serves`). 4x32 is what a large one was
 * before it had 8 CPUs: an installation whose pool still has that class keeps running its large environments, on 4 cores.
 */
export const PRESET_OF_AGENT37_SIZE: Readonly<Record<(typeof AGENT37_SIZES)[number], MachineSizePreset>> = { '4x8': 'small', '4x16': 'medium', '4x32': 'large', '8x32': 'large', '8x64': 'xlarge' };

/** The preset a stored pool's hosts are, from its class (the raw spec JSON, as placement and the API read it); undefined: not an agent37 shape. */
export function presetOfPoolClass(hostClass: unknown): MachineSizePreset | undefined {
    const c = hostClass as { provider?: unknown; agent37?: { size?: unknown } } | null | undefined;
    const size = c?.provider === 'agent37' ? c.agent37?.size : undefined;
    return typeof size === 'string' && Object.prototype.hasOwnProperty.call(PRESET_OF_AGENT37_SIZE, size) ? PRESET_OF_AGENT37_SIZE[size as (typeof AGENT37_SIZES)[number]] : undefined;
}

/**
 * agent37 instance types a host can be (www.agent37.com/docs/agents-api/billing, read 2026-12-10): `vm` (2.5x the
 * default compute rate; the docs disagree on whether its cores are shared) or `performance` (4x, cores held for the VM
 * alone, the same CPU in a busy hour as in a quiet one). The disk rate is the same for both. Fixed for a VM's life.
 */
export const AGENT37_TYPES = ['vm', 'performance'] as const;

/**
 * An agent37 VM per Run host (docs/runtime/host-providers.md): created from the environment's template, or the class's cell
 * base, as `type: vm`. agent37 never deletes a running VM, so the dead-man is its auto-sleep: the fleet touches the host's URL
 * while it keeps the host (extend), a host nobody touched for `ttlSeconds` sleeps, and one asleep for
 * `deleteAfterSleepSeconds` is deleted by agent37 with no fleet alive.
 */
export const Agent37ClassSchema = z.strictObject({
    size: z.enum(AGENT37_SIZES).default('4x16'),
    type: z.enum(AGENT37_TYPES).default('vm'),
    /** The data disk (images, build state, the mirror): at least the base's own, at most agent37's 100. */
    diskGb: z.number().int().min(20).max(100).default(100),
    region: z.enum(['us', 'eu']).default('us'),
    ttlSeconds: z.number().int().min(600).max(86_400).default(7200),
    deleteAfterSleepSeconds: z.number().int().min(3600).max(86_400).default(3600),
    base: CellBase.optional(),
    /**
     * agent37's own network policy on every host of the class, enforced outside the VM: outbound only to `allow` plus the
     * claim hosts read when the host is made, at most 100 entries in all (agent37's limit), private ranges always closed. A
     * second fence behind the cell's egress proxy, never instead of it. Absent: open.
     */
    network: z
        .strictObject({ allow: z.array(z.string().regex(AGENT37_NETWORK_ENTRY, 'an allow entry is a domain, *.domain, an IPv4 address or an IPv4 CIDR range')).min(1).max(100) })
        .optional(),
});

const ClassBase = { kind: z.literal('HostClass'), name: Slug };
export const HostClassSchema = z.discriminatedUnion('provider', [
    z.strictObject({ ...ClassBase, provider: z.literal('static') }),
    z.strictObject({ ...ClassBase, provider: z.literal('fake'), fake: z.strictObject({ memoryMb: z.number().int().positive().default(16_384) }).default({ memoryMb: 16_384 }) }),
    z.strictObject({ ...ClassBase, provider: z.literal('agent37'), agent37: Agent37ClassSchema }),
    // Shapes kept for the adapters to come (§9.3, §9.4); the controller refuses a pool of them until they exist.
    z.strictObject({ ...ClassBase, provider: z.literal('aws'), aws: z.record(z.string(), z.unknown()) }),
    z.strictObject({ ...ClassBase, provider: z.literal('baremetal'), baremetal: z.record(z.string(), z.unknown()) }),
]);
export type HostClass = z.infer<typeof HostClassSchema>;

/** What a Run host of this class starts from when its environment has no template: the class's cell base. */
export const cellBaseOf = (cls: HostClass): string | undefined => (cls.provider === 'agent37' ? cls.agent37.base : undefined);

/** Providers whose Run hosts boot only from a saved image (an environment template or the class's cell base). */
export const IMAGE_PROVIDERS: ReadonlySet<string> = new Set(['agent37']);

/** The host's dead-man: how long it lives on once nobody extends it. */
export const hostTtlSecondsOf = (cls: HostClass): number => (cls.provider === 'agent37' ? cls.agent37.ttlSeconds : 7200);

/** The class has a provider network policy, so the environment's claim hosts are read when a host is made. */
export const hasProviderNetwork = (cls: HostClass): boolean => (cls.provider === 'agent37' && !!cls.agent37.network);

const Capacity = z
    .strictObject({ min: z.number().int().min(0), max: z.number().int().min(0).max(1000), warm: z.number().int().min(0).default(0), stopped: z.number().int().min(0).default(0) })
    .refine((c) => c.min <= c.max, 'capacity.min must be at most capacity.max');

export const HostPoolSchema = z
    .strictObject({
        kind: z.literal('HostPool'),
        name: Slug,
        scope: Scope,
        provider: z.enum(PROVIDER_KINDS),
        lifecycle: PoolLifecycleSchema,
        hostClass: HostClassSchema,
        labels: PoolLabelsSchema.default({}),
        weight: z.number().int().min(0).max(1000).default(0),
        /** Only these orgs may place claims on the pool (a pool being trusted, or one that needs legal sign-off). Absent: every org the scope admits. */
        admission: z.strictObject({ allowOrgs: z.array(z.string().min(1).max(128)).min(1).max(1000) }).optional(),
        perRun: z
            .strictObject({
                registrationTimeoutSeconds: z.number().int().min(60).max(3600).default(600),
                /**
                 * How long the provider may take to report a host running (the create and the machine's boot); the registration window
                 * counts from then, so a provider that boots slowly does not eat it. The enrollment token lives for both. Absent: 900 (agent37's slow
                 * boots measured up to 11 min on dev, 2026-12-05).
                 */
                bootTimeoutSeconds: z.number().int().min(60).max(1800).optional(),
                /**
                 * How long a create may wait for room (the provider's account is full, or it has no machine to give) counted from when
                 * the host is asked for, before the host fails `provider_unavailable`. A Run waits in the queue meanwhile: a burst never
                 * fails for room. The enrollment token lives through the wait, and the hub caps a token at 1 h, so the wait is clamped
                 * to what is left of 1 h after `bootTimeoutSeconds + registrationTimeoutSeconds` (`roomWaitSeconds`). Absent: 2100
                 * (35 min: past the Run's own 30 min wait for room, so the Run's timeout ends first). 900 is the boot window alone.
                 */
                roomWaitSeconds: z.number().int().min(0).max(3600).optional(),
                /**
                 * A host that is running but whose cell has not registered after this long gets one repair (the failed units are reset and
                 * the cell started again); one that still has not registered at `registrationTimeoutSeconds` is replaced once. Must be
                 * below `registrationTimeoutSeconds`. Absent: 360, or 60% of the timeout when that is lower.
                 */
                repairAfterSeconds: z.number().int().min(30).max(3600).optional(),
                maxRunMinutes: z.number().int().min(5).max(24 * 60).default(120),
                /**
                 * Warm hosts (section 7.0.1): per organization and environment, this many hosts are kept made from the environment's
                 * ready template, bound to no Run, so the next Run of that environment starts at once. A host that served a Run is
                 * never kept. Absent: off, every Run waits for its own host. `maxHosts` bounds the idle hosts of the whole pool.
                 */
                warm: z
                    .strictObject({
                        perEnvironment: z.number().int().min(1).max(32),
                        idleMinutes: z.number().int().min(5).max(240).default(30),
                        maxHosts: z.number().int().min(1).max(50).default(4),
                    })
                    .optional(),
                /**
                 * Stopped spare hosts (section 7.0.2): per organization and environment whose Runs asked within `idleHours`, this
                 * many hosts made from the ready template and stopped before they ever enrolled. A Run's or a suite shard's host
                 * resumes one (seconds) instead of creating a host (minutes in a burst); a spare that does not come back in 60 s is
                 * destroyed and the host is created. A stopped spare bills only its disk. Absent: off.
                 */
                spares: z
                    .strictObject({
                        perEnvironment: z.number().int().min(1).max(32),
                        maxHosts: z.number().int().min(1).max(100).default(12),
                        idleHours: z.number().int().min(1).max(168).default(24),
                    })
                    .optional(),
                /**
                 * Kept build hosts (section 8.2.3): after a template build that ended well, the environment's setup host is
                 * stopped, not destroyed, and resumed for that environment's next template build, so its Docker images and build
                 * cache survive. At most one per organization and environment; `maxHosts` bounds the pool's kept hosts;
                 * `idleDays` is how long an unused one is kept (a stopped agent37 VM bills only its disk). Absent: off, a build host is
                 * destroyed after its build as before. Run hosts are never kept.
                 */
                keepBuildHost: z
                    .strictObject({
                        maxHosts: z.number().int().min(1).max(50).default(4),
                        idleDays: z.number().int().min(1).max(13).default(7),
                    })
                    .optional(),
                /**
                 * Kept so pool files that name it still apply; it changes nothing. A Run's base and PR always get a host each
                 * (`run:<org>/<run>/<side>`) on a perRun pool: the environment's size is one VM (candidate-pools.ts).
                 */
                ownHostPerSide: z.boolean().optional(),
            })
            .default({ registrationTimeoutSeconds: 600, maxRunMinutes: 120 }),
        health: z.strictObject({ maxConsecutiveFailures: z.number().int().min(1).max(100).default(3) }).default({ maxConsecutiveFailures: 3 }),
        /** pooled only; required for a pooled pool that a controller drives. */
        capacity: Capacity.optional(),
        /** Where this pool's hosts share images (docs/runtime/shared-image-store.md). Absent: they build as before. Not part of the spec hash. */
        imageStore: ImageStoreConfigSchema.optional(),
        price: z.strictObject({ usdPerHostHour: z.number().min(0).max(100), source: z.enum(['list', 'contract', 'org']) }).optional(),
    })
    .superRefine((p, ctx) => {
        if (p.hostClass.provider !== p.provider) ctx.addIssue({ code: 'custom', path: ['hostClass', 'provider'], message: `the class's provider (${p.hostClass.provider}) is not the pool's (${p.provider})` });
        if (p.lifecycle === 'pooled' && p.provider !== 'static' && !p.capacity) ctx.addIssue({ code: 'custom', path: ['capacity'], message: 'a pooled pool a controller drives needs capacity' });
        if (p.perRun.repairAfterSeconds !== undefined && p.perRun.repairAfterSeconds >= p.perRun.registrationTimeoutSeconds)
            ctx.addIssue({ code: 'custom', path: ['perRun', 'repairAfterSeconds'], message: 'perRun.repairAfterSeconds must be below perRun.registrationTimeoutSeconds' });
        if (p.lifecycle === 'perRun' && p.provider === 'static') ctx.addIssue({ code: 'custom', path: ['lifecycle'], message: 'a static pool cannot create a host per Run' });
    });
export type HostPool = z.infer<typeof HostPoolSchema>;

/** When a running host that has not registered gets its one repair: the pool's `repairAfterSeconds`, else 360 s (60% of the timeout when that is lower). */
export const repairAfterSeconds = (perRun: Pick<HostPool['perRun'], 'registrationTimeoutSeconds' | 'repairAfterSeconds'>): number =>
    perRun.repairAfterSeconds ?? Math.min(360, Math.floor(perRun.registrationTimeoutSeconds * 0.6));

/** How long a perRun host may take to be reported running by its provider: the pool's `bootTimeoutSeconds`, else 900 s. */
export const bootTimeoutSeconds = (perRun: Pick<HostPool['perRun'], 'bootTimeoutSeconds'>): number => perRun.bootTimeoutSeconds ?? 900;

export const parseHostPool = (input: unknown): HostPool => HostPoolSchema.parse(input);

/** The pool's id: its name for a Kodus pool, `org:<id>/<name>` for an org's. */
export const poolIdOf = (p: Pick<HostPool, 'scope' | 'name'>): string => (p.scope === 'kodus' ? p.name : `${p.scope}/${p.name}`);

/** The static pool every org's hand-registered cells fall into (the hub creates it at the first registration). */
export const orgDefaultPoolId = (organizationId: string) => `org:${organizationId}/default`;
/** The static pool of Kodus-owned cells from RUNTIME_MANAGED_CELLS. */
export const KODUS_STATIC_POOL_ID = 'kodus-static';

/** Whether runtime-fleet creates and destroys this pool's hosts (static pools are registered by hand). */
export const isControlled = (p: Pick<HostPool, 'provider'>): boolean => p.provider !== 'static';

/**
 * The hash of what shapes a host: provider, class and lifecycle. Weight, admission, labels and limits change where
 * Runs go, not what a host is, so they never make a host stale (Karpenter's drift hash).
 */
export function poolSpecHash(p: HostPool): string {
    return createHash('sha256').update(stableJson({ provider: p.provider, lifecycle: p.lifecycle, hostClass: p.hostClass })).digest('hex').slice(0, 16);
}

function stableJson(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(stableJson).join(',')}]`;
    if (v && typeof v === 'object') return `{${Object.keys(v as object).sort().map((k) => `${JSON.stringify(k)}:${stableJson((v as Record<string, unknown>)[k])}`).join(',')}}`;
    return JSON.stringify(v);
}

/** The enrollment token's longest life: the hub's own cap (fleet-enrollment.ts), so a room wait never outlives the token it holds. */
export const ENROLLMENT_TOKEN_MAX_SECONDS = 3600;
const DEFAULT_ROOM_WAIT_SECONDS = 2100;

/** How long a perRun host's create may wait for room: the pool's `roomWaitSeconds` (else 2100 s), clamped so the token still covers the boot and the registration. */
export const roomWaitSeconds = (perRun: Pick<HostPool['perRun'], 'roomWaitSeconds' | 'bootTimeoutSeconds' | 'registrationTimeoutSeconds'>): number =>
    Math.max(0, Math.min(perRun.roomWaitSeconds ?? DEFAULT_ROOM_WAIT_SECONDS, ENROLLMENT_TOKEN_MAX_SECONDS - bootTimeoutSeconds(perRun) - perRun.registrationTimeoutSeconds));
