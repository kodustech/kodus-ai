import { z } from 'zod';

import { SOURCE_LINK_URL_PATTERN } from '@libs/runtime/protocol/messages';
import { COMMIT_SHA_PATTERN, COMMIT_SHA_SOURCE } from '@libs/runtime/contracts/commit-sha';

// The source of a repository when the forge credential stays in the product
// (an org's personal token): the worker redeems the source ticket for the
// commit's tarball, puts it in the Runtime bucket under a key of the org, the
// source scope and the commit (every claim of that commit in that scope
// shares it), and the hub serves it to the claim's cell over /cells/source.
// The scope is computed only by the product (POST .../source-tarball/authorize):
// an opaque 32-hex digest of org, team, connection, platform, API host and
// repository, so two orgs, two connections or two hosts never share an object. The key is not a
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

/**
 * In place of a staged object: the forge's own short-lived signed archive URL the product resolved with the org's
 * credential (GitHub's codeload URL, SOURCE_LINK_URL_PATTERN, pinned to the claim's commit). The hub hands it to the
 * claim's cell only (repoSource 'link', feature linkSource) and records nothing of it; never logged.
 */
export const LinkSourceSchema = z.strictObject({
    kind: z.literal('link'),
    url: z.string().max(2_048).regex(SOURCE_LINK_URL_PATTERN),
});
export type LinkSource = z.infer<typeof LinkSourceSchema>;

/** What the worker hands the hub in place of a download token: a staged object, or the forge's signed link. */
export const RepoSourceSchema = z.discriminatedUnion('kind', [HubSourceSchema, LinkSourceSchema]);
export type RepoSource = z.infer<typeof RepoSourceSchema>;

/**
 * The blocker signature of a claim with a link source that no cell can take (none names linkSource, or the hub's
 * chosen cell does not): the worker stages its sources for the hub and asks again; never a blocker a Run ends on.
 */
export const LINK_SOURCE_REFUSED = 'link_source_unsupported';

const ID = /^[A-Za-z0-9_-]{1,128}$/;
const SHA = COMMIT_SHA_PATTERN;
/** A source scope: 32 lowercase hex, opaque (the product's HMAC of the repository's identity). */
const SCOPE = /^[0-9a-f]{32}$/;
const TAIL = new RegExp(`^[0-9a-f]{32}/${COMMIT_SHA_SOURCE}\\.tar\\.gz$`);

/** Whether an org id and a commit can make a source object's key (the org's folder, a full commit sha). */
export const isSourceKeyable = (orgId: string, sha: string): boolean => ID.test(orgId) && SHA.test(sha);

/** Whether a value is a source scope as the product answers it (32 lowercase hex). */
export const isSourceScope = (v: unknown): v is string => typeof v === 'string' && SCOPE.test(v);

type Prefixed = { prefix: string };

/** `${prefix}sources/<orgId>/`: every source object of one org (the purge deletes it whole). Throws on an invalid org id. */
export function sourcesPrefixOf(cfg: Prefixed, orgId: string): string {
    if (!ID.test(orgId)) throw new Error('invalid source object key part');
    return `${cfg.prefix}sources/${orgId}/`;
}

/** `${prefix}sources/<orgId>/<scope>/<sha>.tar.gz`; throws on an invalid org id, a scope that is not 32 hex or a sha that is not a full commit id. */
export function sourceObjectKey(cfg: Prefixed, parts: { orgId: string; scope: string; sha: string }): string {
    if (!SCOPE.test(parts.scope) || !SHA.test(parts.sha)) throw new Error('invalid source object key part');
    return `${sourcesPrefixOf(cfg, parts.orgId)}${parts.scope}/${parts.sha}.tar.gz`;
}

/** Whether a key the worker sent is a source object of this org under this bucket prefix: `<32 hex scope>/<full commit sha>.tar.gz` under `sources/<orgId>/`. */
export function isSourceKeyOf(cfg: Prefixed, orgId: string, key: string): boolean {
    if (!ID.test(orgId)) return false;
    const folder = sourcesPrefixOf(cfg, orgId);
    return key.startsWith(folder) && TAIL.test(key.slice(folder.length));
}
