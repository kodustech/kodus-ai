import type { HostClass, ProviderKind } from './pool';

// The host provider port (docs/runtime/host-providers.md §4.2): the Cluster
// API infrastructure contract cut to what a host needs. An adapter lives in
// apps/runtime/src/fleet/providers/<kind>/; only runtime-fleet holds one.
// Every adapter passes describeHostProviderConformance (./testing.ts).

/** Tags every host carries: `list` finds this installation's hosts by `installation`, the orphan pass by all three. */
export interface HostTags {
    installation: string;
    pool: string;
    host: string;
}

/** What a new host needs to enroll, and nothing else: the token is single use and dead once the cell registered. */
export interface BootstrapPayload {
    hubUrl: string;
    /** PEM of the CA that signs the hub's TLS certificate. */
    hubCa: string;
    /** A kcf_ fleet token (libs/runtime/contracts/fleet-token.ts). */
    token: string;
    /**
     * The installation's OpenBao, for a hub whose vault relay is on: its address and CA, both public. The host reaches it through
     * the hub only and holds no credential of it (docs/runtime/sandbox.md). A cell base from before it refuses the field.
     */
    vault?: { address: string; ca: string };
}

/** Where the cell reads its bootstrap and deletes it (cmd/cell register -bootstrap); /tmp is never in a saved snapshot. */
export const BOOTSTRAP_PATH = '/tmp/kodus-enroll.json';

export interface CreateHostRequest {
    hostId: string;
    /** Idempotency: a retry with the same token returns the same host and never bills a second one. */
    clientToken: string;
    cls: HostClass;
    /** The image or template the host boots from (an agent37 template name); absent: the class's base. */
    from?: string;
    /** Absent only for a stopped spare (docs §7.0.2): a host that must not enroll until a Run resumes it with its own bootstrap. */
    bootstrap?: BootstrapPayload;
    tags: HostTags;
    /**
     * The host will be saved as an environment template (docs/runtime/host-providers.md §8.2), so the provider must keep
     * it snapshottable. Only the template setup host sets it: a Run host is never saved.
     */
    saveable?: true;
    /**
     * Hosts the host's claims may reach beyond its class's own list: the Kodus recommended list (while the org keeps it on) and
     * the environment's approved hosts. Used only by a class with a network policy (agent37 `network`); lowercase.
     */
    egressHosts?: readonly string[];
}

/** `stopping`: a stop was asked and the provider is still saving the disk; a host may be resumed only from `stopped`. */
export type ProviderHostState = 'pending' | 'running' | 'stopping' | 'stopped' | 'gone' | 'failed';

export interface ProviderHost {
    providerId: string;
    state: ProviderHostState;
    tags: Partial<HostTags>;
    /** The provider's reason when failed or degraded (agent37 `status_reason`): logs only. */
    reason?: string;
}

export interface ResumeHostRequest {
    cls: HostClass;
    bootstrap: BootstrapPayload;
}

export interface HostClassFacts {
    vcpu: number;
    memoryMb: number;
    diskGb: number;
    usdPerHour: number;
}

/** What the account may still do now; null fields are unlimited. */
export interface ProviderQuotas {
    canStart: boolean;
    activeHosts: number;
    maxActiveHosts: number | null;
    startsRemaining: { minute: number | null; hour: number | null; day: number | null };
    /** The class's size is not available on the account's plan (the provider's plan). */
    classAvailable: boolean;
    /** Optional: what the account's room is made of, for a provider whose limit is account-wide (agent37). Read by logs, never by a decision. */
    account?: AccountUse;
}

/** The account's memory in use against its limit: the figures behind `canStart`, and (bounded) the instances that fill it, ours or not. */
export interface AccountUse {
    usedGb: number;
    limitGb: number | null;
    needGb: number;
    pastDue: boolean;
    /** Every awake instance counted; `awake` lists at most 10 of them, the largest first. */
    awakeCount: number;
    awake: Array<{ providerId: string; name: string | null; status: string; memoryGb: number }>;
}

/** A frozen host disk saved under a name (agent37 templates): the environment template (§8.2). */
export interface SavedImage {
    name: string;
    state: 'saving' | 'ready' | 'failed';
    reason?: string;
    /** The provider's revision of the image (agent37 `revision` of GET /v1/templates/{name}): changes when an image is saved again under the same name. Absent when the provider does not say. */
    revision?: string;
}

/** Optional: a provider that saves a host as a named image. */
export interface HostImagePort {
    save(req: { providerId: string; name: string }): Promise<SavedImage>;
    get(name: string): Promise<SavedImage | null>;
    /** Idempotent: an image already gone is success. */
    remove(name: string): Promise<void>;
}

/** One command run on the host itself (not in a claim's workload): what a diagnostic read needs. */
export interface HostExecResult {
    exitCode: number | null;
    stdout: string;
    stderr: string;
    timedOut: boolean;
}

export interface HostProvider {
    readonly kind: ProviderKind;
    /** What hosts of this class can do and cost, from the class alone. */
    describe(cls: HostClass): HostClassFacts;
    quotas(cls: HostClass): Promise<ProviderQuotas | null>;
    create(req: CreateHostRequest): Promise<ProviderHost>;
    /** null: the provider does not know the host (gone). */
    get(providerId: string): Promise<ProviderHost | null>;
    /**
     * Optional: the host this provider already made for this host id, or null. A create whose answer was lost (a timeout, a
     * dropped connection) may still have made the host: the caller adopts it instead of waiting to create again.
     */
    findByHost?(tags: Pick<HostTags, 'installation' | 'host'>): Promise<ProviderHost | null>;
    /** Every host carrying this installation's tag, all pages. */
    list(tags: Pick<HostTags, 'installation'>): Promise<ProviderHost[]>;
    /** Idempotent: a host already gone is success. Never takes a host without this installation's tag. */
    destroy(providerId: string): Promise<void>;
    /** Optional: push the host's dead-man deadline to now + ttlSeconds (agent37: its idle timeout). */
    extend?(providerId: string, ttlSeconds: number): Promise<void>;
    /**
     * Optional: asks the provider to stop the host and keep its disk (agent37 stop). Returns when the stop started: the host is
     * `stopping` and reaches `stopped` later, read with `get`. Idempotent. Only a host created `saveable` survives a stop.
     */
    stop?(providerId: string): Promise<void>;
    /**
     * Optional: starts a `stopped` host again on the same disk and hands it a fresh bootstrap (the old identity was sealed away).
     * Throws a ProviderError when the host is not stopped, is gone, or its stop data expired.
     */
    resume?(providerId: string, req: ResumeHostRequest): Promise<ProviderHost>;
    /**
     * Optional: runs one shell command on a running host (the default user; callers use sudo), bounded by `timeoutSeconds`. Read-only diagnostics only (the
     * cell's journal, dmesg) before a destroy; it works while the cell is down. Throws a ProviderError when the host cannot run it.
     */
    exec?(providerId: string, command: string, opts: { timeoutSeconds: number }): Promise<HostExecResult>;
    /** Optional: named images of a host (the template step). */
    readonly images?: HostImagePort;
}
