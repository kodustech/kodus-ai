import { z } from 'zod';

// The source of a claim's repository when the forge credential stays in the
// product (an org's personal token): the worker redeems the source ticket for
// the commit's tarball, puts it in the Runtime bucket under a key of the
// claim, and the hub serves it to the claim's cell over /cells/source. The
// key is not a secret, but it names the org: never in a warning or an info
// line with org data.

/** Hard ceiling of one repository's tarball, on the worker's put and the hub's relay alike. */
export const SOURCE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** The claim's own repository in `source_keys` and on the relay's `repo=` (a member goes by its alias). */
export const SOURCE_PRIMARY = 'primary';

/** What the worker hands the hub in place of a download token. */
export const HubSourceSchema = z.strictObject({ kind: z.literal('hub'), key: z.string().min(1).max(1024) });
export type HubSource = z.infer<typeof HubSourceSchema>;

const ORG = /^[A-Za-z0-9_-]{1,128}$/;
const CLAIM = /^[A-Za-z0-9_.:-]{1,256}$/;
const REPO = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

const validParts = (organizationId: string, claimId: string, repo: string) => ORG.test(organizationId) && CLAIM.test(claimId) && REPO.test(repo);

/** `${prefix}sources/${organizationId}/${claimId}/${repo}.tar.gz`; throws on a part that could leave the claim's folder. */
export function sourceObjectKey(prefix: string, organizationId: string, claimId: string, repo: string): string {
    if (!validParts(organizationId, claimId, repo)) throw new Error('invalid source object key part');
    return `${prefix}sources/${organizationId}/${claimId}/${repo}.tar.gz`;
}

/** Whether a key the worker sent is this claim's object for this repository (whatever bucket prefix the worker runs with). */
export function isSourceKeyOf(key: string, organizationId: string, claimId: string, repo: string): boolean {
    if (!validParts(organizationId, claimId, repo)) return false;
    const tail = sourceObjectKey('', organizationId, claimId, repo);
    if (!key.endsWith(tail)) return false;
    const prefix = key.slice(0, key.length - tail.length);
    return prefix === '' || /^(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*\/)+$/.test(prefix);
}
