import { z } from 'zod';

/** A compose service name (the same shape the recipe and the report accept). */
export const SERVICE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SOURCE_ROOT = /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/;

/** What the setup records of every compose service of the merged compose, booted or not: where its code lives in the repository. */
export const SetupServicesSchema = z
    .array(
        z.strictObject({
            name: z.string().regex(SERVICE_NAME),
            sourceRoots: z.array(z.string().max(200).regex(SOURCE_ROOT)).max(8),
        }),
    )
    .max(64);
export type SetupService = z.infer<typeof SetupServicesSchema>[number];

const isPrefix = (root: string, file: string): boolean => file === root || file.startsWith(`${root}/`);

/**
 * The one service a changed file belongs to when that service did not boot, else undefined (no claim).
 * Longest matching source root wins; a service that booted and shares that best root with it means no claim; a root
 * context is never recorded, so it never attributes. Pure: paths and names only.
 */
export function notBootedServiceOf(file: string, services: readonly SetupService[], booted: readonly string[]): string | undefined {
    const path = file.replace(/^\.\//, '');
    let best = 0;
    let owners: string[] = [];
    for (const s of services) {
        for (const root of s.sourceRoots) {
            if (!isPrefix(root, path)) continue;
            if (root.length > best) {
                best = root.length;
                owners = [s.name];
            } else if (root.length === best && !owners.includes(s.name)) owners.push(s.name);
        }
    }
    if (!owners.length || owners.some((o) => booted.includes(o))) return undefined;
    return [...owners].sort()[0];
}
