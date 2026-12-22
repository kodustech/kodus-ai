import { servingSetup } from '@libs/runtime/run/environment-setup';
import type { EnvironmentSetupProgress, EnvironmentSetupRecord } from '@libs/runtime/run';

export const ENVIRONMENT_SETUP_STORE = Symbol('ENVIRONMENT_SETUP_STORE');

export type { SetupSaveOptions } from '@libs/runtime/run/adapters/pg-environment-setup.store';
import type { SetupSaveOptions } from '@libs/runtime/run/adapters/pg-environment-setup.store';

/** The latest setup of each environment (Environment Health reads it; a Run boots with its recipe). */
export interface EnvironmentSetupStore {
    getRevision?(environmentId: string, organizationId: string, key: string): Promise<EnvironmentSetupRecord | null>;
    get(environmentId: string): Promise<EnvironmentSetupRecord | null>;
    /**
     * Replaces the environment's record, unless the row holds a setup requested after this one. With `yieldToRunning`,
     * also unless the row holds another setup (another key) still `setting_up`: a setup that never started (it waited
     * past its limit for that one) records nothing over it.
     */
    save(record: EnvironmentSetupRecord, opts?: SetupSaveOptions): Promise<void>;
    /**
     * Sets only the running boot's progress of that setup (key), outside the
     * workflow's journal: a live view, best effort; the setup's own saves
     * carry it from the boot's end.
     */
    saveProgress?(environmentId: string, key: string, progress: EnvironmentSetupProgress): Promise<void>;
    /** A template build's setup record by its command key (template-routing-setup.store.ts); other stores have none. */
    getTemplate?(key: string): Promise<EnvironmentSetupRecord | null>;
    /** The environments' setups still running, oldest update first (the setup sweep); template setups are not among them. */
    running?(limit: number): Promise<EnvironmentSetupRecord[]>;
    /** Writes a setup that ended only while the row still holds it (its key) running; true when it wrote. */
    endRunning?(record: EnvironmentSetupRecord): Promise<boolean>;
}

/** The Runtime Postgres store (runtime.runtime_environment_setups), one row per environment (the latest setup). */
export { PgEnvironmentSetupStore } from '@libs/runtime/run/adapters/pg-environment-setup.store';


export async function admittedSetup(store: Pick<EnvironmentSetupStore, 'get' | 'getRevision'>, environmentId: string, organizationId: string, key?: string) {
    const current = servingSetup(await store.get(environmentId));
    if (!key) return current?.organizationId === organizationId ? current : null;
    if (current?.key === key && current.organizationId === organizationId && current.state === 'active') return current;
    const record = await store.getRevision?.(environmentId,organizationId,key);
    if (!record || record.organizationId !== organizationId || record.state !== 'active') throw new Error('Pinned environment setup is unavailable');
    return record;
}
