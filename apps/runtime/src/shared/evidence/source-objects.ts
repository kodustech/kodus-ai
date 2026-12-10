import { z } from 'zod';

// The source of a repository when the forge credential stays in the product
// (an org's personal token): the worker redeems the source ticket for the
// commit's tarball, puts it in the Runtime bucket under a key of the
// commit (content-addressed: every claim of that commit shares it), and the
// hub serves it to the claim's cell over /cells/source. The key is not a
// secret, but it names the org: never in a warning or an info line with org
// data. Objects are never deleted on a claim's release: the bucket lifecycle
// (1 day on `${prefix}sources/`) and the org purge (`sourcesPrefixOf`) end them.

/** Hard ceiling of one repository's tarball, on the worker's put and the hub's relay alike. */
export const SOURCE_MAX_BYTES = 2 * 1024 * 1024 * 1024;

/** An object staged less than this long ago (its LastModified) is reused by another claim of the same commit. */
export const SOURCE_REUSE_MAX_AGE_MS = 12 * 60 * 60_000;

/** The claim's own repository in `source_keys` and on the relay's `repo=` (a member goes by its alias). */
export const SOURCE_PRIMARY = 'primary';

/** The object metadata (x-amz-meta-*) the worker writes with a staged tarball. */
export const SOURCE_META_SHA256 = 'sha256';
export const SOURCE_META_SIZE = 'size';

/** What the worker hands the hub in place of a download token: where the tarball is, and its digest and size. */
export const HubSourceSchema = z.strictObject({
    kind: z.literal('hub'),
    key: z.string().min(1).max(1024),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    size: z.number().int().positive().max(SOURCE_MAX_BYTES),
});
export type HubSource = z.infer<typeof HubSourceSchema>;

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const SHA = /^[0-9a-f]{40}$/;
const TAIL = /^([A-Za-z0-9_-]{1,128})\/([0-9a-f]{40})\.tar\.gz$/;

type Prefixed = { prefix: string };

/** `${prefix}sources/<orgId>/`: every source object of one org (the purge deletes it whole). Throws on an invalid org id. */
export function sourcesPrefixOf(cfg: Prefixed, orgId: string): string {
    if (!ID.test(orgId)) throw new Error('invalid source object key part');
    return `${cfg.prefix}sources/${orgId}/`;
}

/** `${prefix}sources/<orgId>/<repositoryId>/<sha>.tar.gz`; throws on a part that could leave the org's folder. */
export function sourceObjectKey(cfg: Prefixed, parts: { orgId: string; repositoryId: string; sha: string }): string {
    if (!ID.test(parts.repositoryId) || !SHA.test(parts.sha)) throw new Error('invalid source object key part');
    return `${sourcesPrefixOf(cfg, parts.orgId)}${parts.repositoryId}/${parts.sha}.tar.gz`;
}

/** Whether a key the worker sent is a source object of this org under this bucket prefix. */
export function isSourceKeyOf(cfg: Prefixed, orgId: string, key: string): boolean {
    if (!ID.test(orgId)) return false;
    const folder = sourcesPrefixOf(cfg, orgId);
    return key.startsWith(folder) && TAIL.test(key.slice(folder.length));
}
