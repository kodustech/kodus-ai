import { createHash } from 'crypto';

import { cacheNotSaved } from '@libs/runtime/environment';
import { clipChars } from '@libs/runtime/redaction';
import type { EnvironmentSetupRecord } from '@libs/runtime/run';
import { boundKeyOfTemplate } from '@libs/runtime/placement/candidate-pools';
import { templateKeyOf } from '@libs/runtime/run/build-inputs';

import type { BakeProbe, BakeState } from './setup-host';

// How the environment's setup on its template host ended (docs/runtime/host-providers.md §8.2), read from the
// template setup's own record through the setup store, never from the host. Only the setup requested for this setup
// host counts: its command key is the template's bound key and this host's id.

/** The read side of the template setup records (runtime.runtime_template_setups): `PgTemplateSetupStore` fits. */
export interface SetupRecordReader {
    get(setupKey: string, organizationId?: string): Promise<EnvironmentSetupRecord | null>;
}

/** The command key of the setup that builds an environment's template: the bound key and the setup host's id, so it is unique per build. */
export const templateSetupCommandKey = (organizationId: string, environmentId: string, hostId: string) => `${boundKeyOfTemplate(organizationId, environmentId)}:${hostId}`.slice(0, 256);

/**
 * The environment template's key (host-providers.md §8.2.2), a bare hex digest the template name takes:
 * 1. a multi-repository setup's `bakeRefsDigest` (every repository's commit and the recipe): that bake is keyed by them;
 * 2. else, for one repository, the recipe's digest and the digest of the build inputs the product read (lockfiles,
 *    manifests, Dockerfiles, compose files): a commit that changes only app source keeps the key, so the template stays;
 * 3. else (the product could not read the inputs) the commit and the recipe, as before: any main push changes the key.
 * The setup records digests as `sha256:<hex>`; a value that is not a digest (an image tag such as `latest`) is no key.
 */
export function bakeFingerprintOf(rec: Pick<EnvironmentSetupRecord, 'bakeRefsDigest' | 'imageId'> & Partial<Pick<EnvironmentSetupRecord, 'sha' | 'recipe' | 'buildInputsDigest'>>): string | null {
    const refs = rec.bakeRefsDigest?.replace(/^sha256:/, '');
    if (refs && /^[0-9a-f]{16,64}$/.test(refs)) return refs;
    // Only a setup that baked has a template to key (imageId is set by an accepted bake).
    const byInputs = rec.imageId ? templateKeyOf(rec.recipe?.digest, rec.buildInputsDigest) : undefined;
    if (byInputs) return byInputs;
    const image = rec.imageId?.replace(/^sha256:/, '');
    if (image && /^[0-9a-f]{16,64}$/.test(image)) return image;
    // A setup of one repository bakes by its commit alone (setupRefsDigest is a multi-repository key), and its image id
    // is a tag: the commit and the recipe it booted name that bake. Without this no environment of one repository ever
    // got a template, and every Run and suite shard of it built from the cell base (kr-mono on dev).
    const recipe = rec.recipe?.digest?.replace(/^sha256:/, '');
    if (rec.imageId && rec.sha && /^[0-9a-f]{40,64}$/.test(rec.sha) && recipe && /^[0-9a-f]{16,64}$/.test(recipe)) {
        return createHash('sha256').update(`${rec.sha}\0${recipe}`).digest('hex');
    }
    return null;
}

/**
 * The setup blockers the product raised before anything booted (runtime-commands.ts SETUP_REQUEST_BLOCKER_KINDS) that no other
 * pool, cell base or retry can change: the repository download token could not be issued (the repository is no longer
 * connected), there is no commit to build, the platform cannot be read, the recipe cannot be read or is invalid. A Git API that
 * did not answer (`setup:git_unavailable`) can pass, and backs off as any failure does.
 */
export const SETUP_REFUSED_SIGNATURES: ReadonlySet<string> = new Set(['setup:token_unavailable', 'setup:no_ref', 'setup:unsupported_platform', 'setup:recipe_unreadable', 'setup:recipe_invalid']);
/** The most a blocker's cause takes in the template row's failure: one line the environment screen shows. */
export const BAKE_CAUSE_MAX = 300;

/** The blocked setup's first blocker as `<signature>: <message>`, on one line and bounded; undefined when it names none. */
export function blockedCauseOf(rec: Pick<EnvironmentSetupRecord, 'blockers'>): string | undefined {
    const b = rec.blockers?.[0];
    if (!b?.signature) return undefined;
    const text = `${b.signature}${b.message ? `: ${b.message}` : ''}`.replace(/\s+/g, ' ').trim();
    return text.length > BAKE_CAUSE_MAX ? `${clipChars(text, BAKE_CAUSE_MAX - 3)}...` : text;
}

/**
 * When the environment's setup last ended: a template build's setup refusal older than it holds nothing (TemplateStore.holds),
 * so a new setup (the repository connected again, a recipe fixed) builds again. Undefined when the record does not say.
 */
export function setupAtOf(rec: Pick<EnvironmentSetupRecord, 'finishedAt' | 'updatedAt'>): Date | undefined {
    const t = Date.parse(rec.finishedAt ?? rec.updatedAt ?? '');
    return Number.isFinite(t) ? new Date(t) : undefined;
}

/** What a finished or running setup record says about its bake: the same for a template's own setup and for an adopted host's. */
function bakeStateOf(rec: EnvironmentSetupRecord): BakeState {
    if (rec.state === 'setting_up') return { state: 'running' };
    if (rec.state === 'blocked') {
        // The blocker goes with the failure (dev 2026-12-16: the row said only `bake_failed` while the setup said why).
        const cause = blockedCauseOf(rec);
        const refused = !!rec.blockers?.[0] && SETUP_REFUSED_SIGNATURES.has(rec.blockers[0].signature);
        return { state: 'failed', reason: refused ? 'setup_refused' : 'bake_failed', ...(cause ? { cause } : {}) };
    }
    const fingerprint = bakeFingerprintOf(rec);
    if (!fingerprint) return { state: 'failed', reason: 'bake_failed' };
    return { state: 'done', ...(rec.imageId ? { baked: true as const } : {}), fingerprint, ref: rec.refSource === 'default_branch' ? 'default_branch' : 'other', ...(rec.sha ? { sha: rec.sha } : {}), ...(rec.cellId ? { cellId: rec.cellId } : {}), ...(cacheNotSaved(rec.bootTiming?.buildSteps?.buildCache) ? { cacheSaved: false as const } : {}) };
}

export class SetupRecordBakeProbe implements BakeProbe {
    constructor(private readonly setups: SetupRecordReader) {}

    async read(req: { hostId: string; organizationId: string; environmentId: string }): Promise<BakeState> {
        // Only this host's own setup counts: it is read by its exact key, an earlier attempt's record is another row.
        const rec = await this.setups.get(templateSetupCommandKey(req.organizationId, req.environmentId, req.hostId), req.organizationId);
        if (!rec || rec.organizationId !== req.organizationId) return { state: 'running' };
        return bakeStateOf(rec);
    }
}

/** The read side of the environment's own setup record (runtime.runtime_environment_setups, by environment id): `PgEnvironmentSetupReads` fits. */
export interface EnvironmentSetupReader {
    get(environmentId: string): Promise<EnvironmentSetupRecord | null>;
}

/**
 * How the environment's own setup ended on a host the template build adopted (host-providers.md §8.2.4): its record is the
 * environment's record. Only the setup the adoption named (`setupKey`) counts: another key means a newer setup replaced it,
 * and what that one baked is not what this host holds. The caller still holds the record's cell to the host's own cell.
 */
export class EnvironmentRecordBakeProbe implements BakeProbe {
    constructor(private readonly setups: EnvironmentSetupReader) {}

    async read(req: { hostId: string; organizationId: string; environmentId: string; setupKey?: string }): Promise<BakeState> {
        if (!req.setupKey) return { state: 'running' };
        const rec = await this.setups.get(req.environmentId);
        if (!rec || rec.organizationId !== req.organizationId) return { state: 'running' };
        if (rec.key !== req.setupKey) return { state: 'failed', reason: 'setup_superseded' };
        return bakeStateOf(rec);
    }
}
