import { ClaimBindingSchema, MAX_ENVIRONMENT_ACCOUNTS } from '@libs/runtime/contracts/environment-bindings';
import { z } from 'zod';
import { BrowserExploreRequestSchema, BrowserExploreResultSchema } from '@libs/runtime/contracts/browser-exploration';
import { SessionOpenRequestSchema, SessionOpenResultSchema } from '@libs/runtime/contracts/login-session';

import {
    BLOCKER_KINDS,
    BlockerKindSchema as SharedBlockerKindSchema,
    SECURITY_VIOLATION_SIGNATURE,
    CELL_OWNERS,
    CLAIM_CONSUMERS,
    ExposeSchema,
    VM_HEALTH,
    BROWSER_REFUSALS,
    type BrowserRefusal,
} from '@libs/runtime/contracts/enums';
import { AUTHORED_FILES_LIMITS, AUTHORED_FILES_MODES, AuthoredFilesSchema } from '@libs/runtime/contracts/authored-files';
import { MACHINE_SIZE_LIMITS, type MachineSize, MachineSizeSchema } from '@libs/runtime/contracts/machine-size';
import { ExactHostnameSchema } from '@libs/runtime/contracts/boundary-values';
import { CELL_ISOLATIONS, ISOLATION_BACKEND_NAME, MACHINE_ARCHES } from '@libs/runtime/contracts/isolation';
import { MAX_WORKSPACE_REPOSITORIES, REPOSITORY_ALIAS_PATTERN } from '@libs/runtime/contracts/workspace';
import { EVIDENCE_CONTENT_TYPES, EVIDENCE_UPLOAD_TYPES, type EvidenceUploadType } from '@libs/runtime/contracts/evidence';
import { EvidenceRefSchema, ProbeResultSchema, ProbeSchema } from '@libs/runtime/probe';
import { PREVIEW_TUNNEL_TICKET_PATTERN, PREVIEW_TUNNEL_URL_PATTERN, PreviewIdSchema } from '@libs/runtime/contracts/preview';
import { SandboxOpCheckedSchema, SandboxResultSchema } from './sandbox';
import { COMMIT_SHA_SOURCE, CommitShaSchema } from '@libs/runtime/contracts/commit-sha';

// Cell protocol bodies (docs §1b, ADR-051). Every object is strict: an
// unknown or case-variant key is refused, so TS and Go read the same frame.

const id = z.string().min(1).max(128);
const timeoutMs = z.number().int().min(1).max(600_000);
const ms = z.number().int().min(0);
// An exact hostname (lowercase, no port, no scheme). The proxy and the
// resolver compare it byte for byte; a leading "*." is not accepted.
const hostname = ExactHostnameSchema;

const ExposeListSchema = z.array(ExposeSchema).max(64);

// One host of the inspected egress tier (feature egressTiers,
// docs/runtime/egress-allowlist.md §6): an approval made as inspected. The
// cell lets only a GET or HEAD under one of its path prefixes, with no body,
// reach it; the host must also be on the claim's allowlist (egressAllow).
const EgressInspectPath = z.string().min(1).max(256).regex(/^\/[\x21-\x7e]*$/);
export const EgressInspectSchema = z.strictObject({
    host: hostname,
    paths: z.array(EgressInspectPath).min(1).max(16),
});
const EgressInspectListSchema = z.array(EgressInspectSchema).max(256);

// One path segment that is not `.` or `..` (RE2 has no lookahead, and the Go
// cell compiles these patterns, so the exclusion is spelled out).
const SEGMENT = '(?:[A-Za-z0-9_-][A-Za-z0-9_.-]*|\\.[A-Za-z0-9_-][A-Za-z0-9_.-]*|\\.\\.[A-Za-z0-9_.-]+)';
// A file path segment: anything but a separator, a backslash, NUL, `.` or `..`.
const FILE_SEGMENT = '(?:[^/\\\\.\\x00][^/\\\\\\x00]*|\\.[^/\\\\.\\x00][^/\\\\\\x00]*|\\.\\.[^/\\\\\\x00]+)';
/** An upload's path: relative, segments of FILE_SEGMENT (the cell also refuses `.git` and its own `.kodus*`/`.kody*`). */
export const UPLOAD_PATH = new RegExp(`^${FILE_SEGMENT}(/${FILE_SEGMENT})*$`);
// A DNS name whose last label starts with a letter: no IPv4 literal.
const DNS_HOST = '(?:[A-Za-z0-9-]+\\.)*[A-Za-z][A-Za-z0-9-]*';

/**
 * Where the cell downloads the code (ADR-052): the provider's API, never a
 * URL the hub builds. The cell maps (provider, apiBase, fullName, sha) to the
 * provider's tarball route itself and refuses an apiBase it was not
 * configured to reach.
 */
export const RepoRefSchema = z.strictObject({
    provider: z.enum(['github', 'gitlab', 'bitbucket', 'azure_repos', 'forgejo']),
    // owner/repo (or group/subgroup/repo); no `.` or `..` segment, so the
    // cell's tarball route cannot be walked to another API path.
    fullName: z
        .string()
        .min(3)
        .max(512)
        .regex(new RegExp(`^${SEGMENT}(/${SEGMENT})+$`)),
    // https to a DNS name; plain http only to a local name (localhost,
    // 127.0.0.1 or a one-label service name), never to an IP like the
    // metadata address, so the download token never crosses the network in clear.
    apiBase: z
        .string()
        .max(512)
        .regex(new RegExp(`^(https://${DNS_HOST}|http://(localhost|127\\.0\\.0\\.1|[A-Za-z0-9-]+))(:[0-9]{1,5})?(/${SEGMENT})*/?$`)),
});

// claim.acquire size (contracts/machine-size.ts).
export { MACHINE_SIZE_LIMITS, MachineSizeSchema, type MachineSize };
// claim.acquire recipe.files (contracts/authored-files.ts).
export { AUTHORED_FILES_LIMITS, AuthoredFilesSchema };

/**
 * The recipe a claim boots with (claim.acquire recipe), as the worker sends
 * it to the hub and the hub to the cell. `files`: the Dockerfiles and compose
 * files Kody wrote with an authored recipe, which the cell writes under
 * .kodus/ of the checkout before it boots, never over a file the checkout
 * has. Only with a recipe text: a claim whose default branch has no recipe
 * carries no files either.
 */
export const ClaimRecipeSchema = z
    .strictObject({
        path: z.string().min(1).max(256),
        content: z.string().max(65_536).nullable(),
        digest: z.string().max(128).optional(),
        files: AuthoredFilesSchema.optional(),
        /** Feature authoredFilesFill: how the cell lays `files` into the checkout (AUTHORED_FILES_MODES); absent: create. */
        filesMode: z.enum(AUTHORED_FILES_MODES).optional(),
    })
    .refine((r) => !r.files || r.content !== null, { message: 'authored files come only with a recipe', path: ['files'] })
    .refine((r) => !r.filesMode || !!r.files, { message: 'filesMode comes only with files', path: ['filesMode'] });
export type ClaimRecipe = z.infer<typeof ClaimRecipeSchema>;

/**
 * A Run's canaries (ADR-043) as claim.acquire carries them: decoys the cell
 * plants in the workload (config: an env var; npmrc: a credentials file) so
 * code that reads and sends them out shows itself. Never a real secret:
 * HMAC values the worker derives per Run and checks every boundary for (LLM
 * prompt, egress, evidence, publication). The cell keeps them in memory
 * only, never in a label, a log or a frame it sends. Slot seed is checked
 * but not planted by a cell (it needs the app's database).
 */
export const CANARY_SLOTS = ['npmrc', 'config', 'seed'] as const;
export const ClaimCanarySchema = z.strictObject({
    slot: z.enum(CANARY_SLOTS),
    value: z.string().regex(/^[A-Za-z0-9_]{16,64}$/),
});
export type ClaimCanary = z.infer<typeof ClaimCanarySchema>;

/**
 * A Run's drawn identifiers (spec §4 Replay, S-36, ADR-039): the hostname
 * of the workload's services, the seed's user name and the seed's e-mail
 * domain. The worker draws them per Run from the Run's secret
 * (runIdentityOf), the same for both sides, so base and PR stay comparable
 * and a PR cannot hardcode the values its probes will use. The cell sets
 * them in every service's env under RUN_IDENTITY_ENV (a recipe's seed reads
 * them there) and as the hostname of a service that names none. Not a
 * secret, never a label.
 */
export const RUN_IDENTITY_ENV = { hostname: 'KODUS_RUN_HOSTNAME', user: 'KODUS_RUN_USER', domain: 'KODUS_RUN_DOMAIN' } as const;
export const RUN_IDENTITY_HOSTNAME_PATTERN = /^[a-z][a-z0-9-]{1,61}[a-z0-9]$/;
export const RUN_IDENTITY_USER_PATTERN = /^[a-z][a-z0-9_]{2,31}$/;
export const RUN_IDENTITY_DOMAIN_PATTERN = /^[a-z0-9][a-z0-9-]{0,62}(\.[a-z0-9][a-z0-9-]{0,62}){1,4}$/;
export const ClaimRunIdentitySchema = z.strictObject({
    hostname: z.string().regex(RUN_IDENTITY_HOSTNAME_PATTERN),
    user: z.string().regex(RUN_IDENTITY_USER_PATTERN),
    domain: z.string().max(253).regex(RUN_IDENTITY_DOMAIN_PATTERN),
});
export type ClaimRunIdentity = z.infer<typeof ClaimRunIdentitySchema>;

/**
 * How a repository reaches the cell when no download token does (claim.acquire repoSource and repos[].repoSource):
 * `hub`, the tarball the worker staged, over /cells/source (feature hubSource); `link`, the forge's own short-lived
 * signed archive URL (feature linkSource), downloaded by the cell straight from the forge with no credential of ours.
 */
export const REPO_SOURCE_KINDS = ['hub', 'link'] as const;
export type RepoSourceKind = (typeof REPO_SOURCE_KINDS)[number];

/**
 * The only host a `link` source may name: GitHub's archive host. GitHub's
 * GET /repos/{o}/{r}/tarball/{ref} answers 302 to it, and for a private
 * repository the URL carries a token that expires after five minutes
 * (docs.github.com/en/rest/repos/contents#download-a-repository-archive-tar).
 * A self-hosted forge (GHES included) is never a link: cells must not reach
 * private hosts, which allowlist the hub's fixed address only.
 */
export const SOURCE_LINK_HOST = 'codeload.github.com';

/**
 * A `link` source URL: https, SOURCE_LINK_HOST, no port or user info, GitHub's tarball path pinned to a full commit,
 * and at most GitHub's `token` query. Checked by the product before it answers, by the hub, and by the cell's decoder.
 */
export const SOURCE_LINK_URL_PATTERN = new RegExp(
    `^https://codeload\\.github\\.com/[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}/legacy\\.tar\\.gz/${COMMIT_SHA_SOURCE}(\\?token=[A-Za-z0-9_-]{1,512})?$`,
);

/** The commit a `link` source URL is pinned to (the last path segment), or undefined when the URL is not a link source. */
export function sourceLinkCommit(url: string): string | undefined {
    if (!SOURCE_LINK_URL_PATTERN.test(url)) return undefined;
    return /\/legacy\.tar\.gz\/([0-9a-f]+)(?:\?|$)/.exec(url)?.[1];
}

/** Most git submodules one claim fetches (recipe `submodules`, RECIPE_MAX_SUBMODULES). */
export const MAX_CLAIM_SUBMODULES = 16;

/**
 * One git submodule of the claim's repository (claim.acquire submodules, feature submodules): the repository its
 * .gitmodules URL names, at the commit the claim's commit pins, fetched with a download token for that repository only
 * into `path` (relative to the repository's root, empty or absent in its checkout).
 */
export const ClaimSubmoduleSchema = z.strictObject({
    // Segments with no slash, backslash or NUL; never `.` or `..` (the cell checks the path against the checkout again).
    path: z
        .string()
        .min(1)
        .max(512)
        .regex(/^[^/\\\x00]+(\/[^/\\\x00]+)*$/)
        .refine((p) => !p.split('/').some((s) => s === '.' || s === '..'), { message: 'a submodule path stays inside the repository' }),
    repo: RepoRefSchema,
    sha: CommitShaSchema,
    repoToken: z.string().min(1).max(8_192),
});
export type ClaimSubmodule = z.infer<typeof ClaimSubmoduleSchema>;

/**
 * One other repository of a multi-repository claim (claim.acquire repos):
 * fetched like `repo`, at its own commit, with a download token for that
 * repository only, into the workspace directory named by its alias.
 */
export const ClaimRepoSchema = z.strictObject({
    alias: z.string().regex(REPOSITORY_ALIAS_PATTERN),
    repo: RepoRefSchema,
    sha: CommitShaSchema,
    // Exactly one of repoToken (the cell downloads from the forge) and
    // repoSource 'hub' (the cell downloads the tarball the hub holds,
    // feature hubSource: an org's personal token never leaves the product).
    repoToken: z.string().min(1).max(8_192).optional(),
    // 'link' (feature linkSource): the forge's signed archive URL in repoSourceUrl.
    repoSource: z.enum(REPO_SOURCE_KINDS).optional(),
    // With repoSource 'hub' only: the staged tarball's SHA-256 (hex) and size in
    // bytes; the cell refuses a download that does not match before extracting.
    repoSourceSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
    repoSourceSize: z.number().int().min(1).max(2 * 1_024 * 1_024 * 1_024).optional(),
    // With repoSource 'link' only: the signed URL (SOURCE_LINK_URL_PATTERN), pinned to `sha`. A secret for its
    // few minutes: never logged, stored or put in a message.
    repoSourceUrl: z.string().max(2_048).regex(SOURCE_LINK_URL_PATTERN).optional(),
}).refine((r) => (r.repoToken === undefined) !== (r.repoSource === undefined), {
    message: 'a repository has a download token or the hub source, exactly one',
    path: ['repoToken'],
}).refine((r) => (r.repoSource === 'hub') === (r.repoSourceSha256 !== undefined && r.repoSourceSize !== undefined), {
    message: 'the hub source comes with its SHA-256 and size, and only with it',
    path: ['repoSourceSha256'],
}).refine((r) => (r.repoSource === 'link') === (r.repoSourceUrl !== undefined) && (r.repoSourceUrl === undefined || sourceLinkCommit(r.repoSourceUrl) === r.sha), {
    message: 'the link source comes with its URL, pinned to the commit, and only with it',
    path: ['repoSourceUrl'],
});
export type ClaimRepo = z.infer<typeof ClaimRepoSchema>;

/** Why claim.acquire repos is malformed, or undefined: each alias once (the Go cell's protocol.refine says the same). */
export function claimReposError(repos: readonly { alias: string }[] | undefined): string | undefined {
    const seen = new Set<string>();
    for (const r of repos ?? []) {
        if (seen.has(r.alias)) return `repos: alias ${r.alias} twice`;
        seen.add(r.alias);
    }
    return undefined;
}

/**
 * One org secret as claim.acquire and sandbox.acquire carry it
 * (docs/runtime/sandbox.md "Secrets: OpenBao"): a reference, never the value.
 * id is the secret's key in the store (orgs/<org>/secrets/<id>), name the env
 * var the machines see its placeholder in (id is name in lower case), hosts
 * the exact hosts the injector may send the value to. The cell makes a new
 * placeholder per claim; the value stays in the store and reaches only those
 * hosts, added by the injector on the way out.
 */
export const MAX_CLAIM_SECRETS = 100;
export const MAX_CLAIM_SECRET_HOSTS = 16;

// Text bounds the cell clips its redacted output to (internal/redact).
/** The longest stdout or stderr a step.result exec carries. */
export const STEP_EXEC_OUTPUT_MAX = 16_384;
/** The longest chunk one step.stream carries. */
export const STEP_STREAM_CHUNK_MAX = 65_536;
/** The longest reason a claim.failed carries. */
export const CLAIM_FAILED_REASON_MAX = 4_096;
/** The longest message a blocked carries. */
export const BLOCKED_MESSAGE_MAX = 4_096;
/** The longest log line a failure bundle or a claim.progress carries. */
export const LOG_LINE_MAX = 2_048;

/**
 * The OpenBao token a claim's secrets are read with (feature secretToken): minted by the hub for this claim, its
 * policy reads the claim's org alone, it ends with the claim's ceiling. OpenBao's service tokens are "s." and
 * base62-ish characters; the bounds only keep a malformed value off the wire. Never logged, never stored by the hub.
 */
export const CLAIM_SECRETS_TOKEN_PATTERN = /^[A-Za-z0-9._-]{8,512}$/;
export const ClaimSecretsTokenSchema = z.string().regex(CLAIM_SECRETS_TOKEN_PATTERN);

export const ClaimSecretSchema = z.strictObject({
    id: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    name: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/),
    hosts: z.array(hostname).min(1).max(MAX_CLAIM_SECRET_HOSTS),
});
export type ClaimSecret = z.infer<typeof ClaimSecretSchema>;

/** Why a claim's secrets are malformed, or undefined: each id once, id is the name in lower case (the Go cell's protocol.refine says the same). */
export function claimSecretsError(secrets: readonly { id: string; name: string }[] | undefined): string | undefined {
    const seen = new Set<string>();
    for (const s of secrets ?? []) {
        if (s.name.toLowerCase() !== s.id) return `secrets: ${s.id} is not the lower case of ${s.name}`;
        if (seen.has(s.id)) return `secrets: ${s.id} twice`;
        seen.add(s.id);
    }
    return undefined;
}

/** A compose service name an exec may target (the recipe's service names). */
export const EXEC_SERVICE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/;

/**
 * Optional claim.acquire fields a cell advertises it decodes (hello
 * features). Every field added to claim.acquire after the first cells
 * shipped is one of these: the hub leaves it out for a cell that did not
 * name it.
 *   - seedsCache: claim.acquire seedsCache (a setup seeds the build cache).
 *   - skipBake: claim.acquire skipBake (a base built cold: no bake, no pool
 *     machine, no shared image).
 *   - claimSize: claim.acquire size (the environment's machine size).
 *   - egressAllow: claim.acquire egressAllow (the approved hosts as the
 *     claim starts). A cell without it gets them in the egress.policy the
 *     hub pushes after claim.ready, as before the field existed.
 *   - poolMachineSize: pool.target machineSize (pool machines made at the
 *     environment's machine size). A cell without it makes them at its
 *     default size, which no sized claim adopts, so the hub sends a sized
 *     environment's pool to such a cell as size 0.
 *   - authoredFiles: claim.acquire recipe.files (the build files Kody wrote
 *     with its recipe). A recipe that needs them never boots without them:
 *     the hub refuses the claim for a cell that does not name it.
 *   - readyBuildSteps: claim.ready timing.buildSteps (where the boot's image
 *     builds spent their time, step by step). This one goes the other way,
 *     cell to hub: see HUB_ACCEPTED_FEATURES.
 *   - bootPhases: claim.ready timing.phases and claim.failed phases (where
 *     the boot spent its time, in words: the base image pull, each RUN, the
 *     export of the layers, moving the image into Docker, compose up, the
 *     first healthy answer). Cell to hub, like readyBuildSteps; claim.failed
 *     carries the phases of a boot that failed, and claim.progress the
 *     phases so far while it runs (the one still running marked running), so
 *     a boot stopped at its ceiling still says where it was.
 *   - cellMemory: heartbeat memory (what the cell may commit to claims and
 *     what it has committed, builds included). Cell to hub, like
 *     readyBuildSteps: sent only to a hub whose hello ack accepts it. The
 *     hub then admits a claim only when its memory fits (ADR-070); without
 *     it, the hub admits by free slots alone, as before.
 *   - timedRequests, serviceLogs, dbEffects, outboundCalls, execCast: the
 *     evidence a cell captures around a step (EVIDENCE-CAPTURE-DESIGN). Both
 *     ways: the hub sends probe.run/exec `evidence` (what to capture and the
 *     upload grants) only to a cell that named the feature, and the cell
 *     sends the result's field (requests[].at, probe.evidence logs/db/
 *     outbound, exec.refs) only to a hub that accepts it. The verdict never
 *     reads any of them.
 *   - canaries: claim.acquire canaries (the Run's decoys, ADR-043). A cell
 *     without it plants none; the worker still checks every boundary.
 *   - runIdentity: claim.acquire identity (the Run's drawn hostname, seed
 *     user and seed domain). A cell without it gets none, and the hub
 *     reports the claim without it (Claim.identity), so the probes keep the
 *     recipe's own values on both sides.
 *   - browser: the cell plays browser probes in its browser runner (ADR-071).
 *     Both ways: the hub sends the browser capture, its upload grants and
 *     the baseline screenshots only to a cell that names it, and the cell
 *     sends probe.browser (steps, pixel diffs, network, console) only to a
 *     hub that accepts it. A cell without it refuses a browser probe with
 *     browser_unavailable, as before the runner existed.
 *   - workspace: claim.acquire repos (the other repositories of a
 *     multi-repository environment, each fetched with its own token into
 *     its own directory) and exec.repository (a command on one of them).
 *     The hub sends either only to a cell that names it; a cell that does
 *     not refuses a recipe with services.needs.
 *   - sandbox: the cell boots sandbox.acquire (one tool container under its
 *     isolation, no compose, no Run) and runs sandbox.op through the guest
 *     agent inside it. The hub sends either only to a cell that names it.
 *   - traceContext: the envelope's traceparent (W3C trace context). The
 *     hub sends it on a claim's frames, from the span that sends them, so the
 *     cell's spans join the Run's trace; the cell passes it on to its guest
 *     agent. A cell without it gets no traceparent.
 *   - readyStart: claim.ready start (whether the claim's workload came
 *     cold, from a pool machine or from a bake this cell made). Cell to hub,
 *     like readyBuildSteps: sent only to a hub whose hello ack accepts it.
 *   - secrets: claim.acquire and sandbox.acquire secrets (the org's secrets
 *     by reference). The cell gives each a placeholder per claim in the
 *     machines' env and signs it into the claim's egress policy, so the
 *     injector swaps it for the value on its hosts. A cell without it gets
 *     none, and its machines hold no placeholder.
 *   - egressTiers: claim.acquire and sandbox.acquire egressInspect and
 *     egressRecommended, and egress.policy inspect
 *     (docs/runtime/egress-allowlist.md): the approvals made as inspected,
 *     and whether the org keeps the Kodus recommended list on. A cell
 *     without it gets the hosts in egressAllow alone (an inspected approval
 *     reaches it as a plain one) and has no recommended list to turn off.
 *   - preview: claim.acquire consumer preview, and preview.tunnel,
 *     preview.route and preview.unroute (docs/runtime/preview-urls.md §9.1).
 *     The hub sends a cell without it no preview claim.
 *   - buildStateEvicted: heartbeat evictedBuildStates (the environments
 *     whose build state the cell's disk floor removed and no setup of their
 *     default branch made again: their builds run with no cache until one
 *     does). Cell to hub, like readyBuildSteps: sent only to a hub whose
 *     hello ack accepts it. The list is the cell's whole ledger each time:
 *     from a cell that named the feature, a heartbeat without it has none.
 *   - buildStateRebuildCost: heartbeat evictedBuildStates[].rebuildSeconds,
 *     how long the build that made each evicted state from none took (the
 *     cost of the next build that finds it gone with no cache). Cell to hub:
 *     sent only to a hub whose hello ack accepts it.
 *   - cellProtocols: hello ack cellProtocols, the cell protocol versions the
 *     hub accepts at hello (MIN_CELL_PROTOCOL_VERSION to PROTOCOL_VERSION,
 *     the skew policy in envelope.ts). The cell keeps it on its host, so
 *     `cell update` refuses a release this hub would refuse at hello
 *     (docs/runtime/cell-distribution.md). A cell without it gets the ack
 *     it always got.
 *   - execService: exec service (the command runs in that compose
 *     service's container). A cell without it never gets the field: the
 *     hub answers exec_service_unavailable.
 */
export const CELL_FEATURES = [
    'seedsCache',
    'claimSize',
    'egressAllow',
    'poolMachineSize',
    'authoredFiles',
    'readyBuildSteps',
    'bootPhases',
    'cellMemory',
    'timedRequests',
    'serviceLogs',
    'dbEffects',
    'outboundCalls',
    'execCast',
    'browser',
    'canaries',
    'browserExplore',
    'recipeFakes',
    'seededSQL',
    'workspace',
    'sandbox',
    'secrets',
    'readyStart',
    'traceContext',
    'preview',
    'buildStateEvicted',
    'egressTiers',
    'snapshots',
    // snapshot.forget: the hub has the cell remove an org's sessions (a PR
    // closed, docs/runtime/isolation-p3-snapshots.md). An older cell keeps
    // them to SessionTTL; the hub sends it the frame only when named.
    'snapshotForget',
    // heartbeat host: the KVM host's SMT, KSM, swap, unmitigated CPU
    // vulnerabilities and microcode, and the cell's host policy (shared
    // cells refuse an unsafe host; dedicated ones start and report it). Cell
    // to hub, like readyBuildSteps: sent only to a hub whose hello ack
    // accepts it.
    'hostHardening',
    'buildStateRebuildCost',
    'runIdentity',
    'cellProtocols',
    // claim.exercised and step.result exercised: after the probes, the cell
    // counts which of the PR's changed lines its Node services ran
    // (EXERCISED_LINES_LIMITS). The hub sends the frame only to a cell that
    // names it. The 33rd name: a cell names it only while its hello stays
    // within HELLO_FEATURES_OLDER_HUB_MAX, so a hub older than the 64 still
    // accepts the hello.
    'exercisedLines',
    // Shared baked environments (docs/runtime/shared-baked-environments.md):
    // the cell pushes each image of its bakes to the org's registry and pulls
    // another cell's by digest. Both ways: the hub sends claim.acquire
    // sharedImages only to a cell that names it, and the cell sends
    // image.shared only to a hub that accepts it. Like exercisedLines, a cell
    // names it only while its hello stays within HELLO_FEATURES_OLDER_HUB_MAX.
    'bakeShare',
    // heartbeat sandboxPool: the warm pool of blank sandboxes (target and
    // ready), for the self-hosted Sandboxes screen. Cell to hub, sent only to
    // a hub whose hello ack accepts it; a cell without a pool does not name it.
    // Like bakeShare, only while the hello stays within HELLO_FEATURES_OLDER_HUB_MAX.
    'sandboxPool',
    // Tool layers (docs/runtime/persistent-state.md section 4): sandbox.acquire
    // toolLayers and layerBuild, claim.ready toolLayers, hello capabilities
    // sandboxImageDigest, and the builder's toollayer.built and
    // toollayer.failed. The hub sends the fields only to a cell that names it
    // and the cell sends the results only for a layerBuild it was asked. A
    // cell names it only with a content digest for its sandbox image (U6),
    // and, like sandboxPool, only while the hello stays within
    // HELLO_FEATURES_OLDER_HUB_MAX.
    'toolLayers',
    // heartbeat evictedBuildStates[].freeBytes and floorBytes: the free space
    // of the volume when the disk floor removed the state, and the floor it
    // kept, so the environment says why its cache was not kept. Cell to hub,
    // sent only to a hub whose hello ack accepts it; at the end, like the
    // features before it, so an older hub's trim drops it first.
    'buildStateDiskFacts',
    // claim.acquire consumer 'suite' (docs/runtime/e2e-suites.md section 4): a claim for one shard of the repository's own
    // e2e suite. A cell's strict decoder refuses a consumer it does not know, so the hub sends it only to a cell that
    // names this; at the end, like the features before it, so an older hub's trim drops it first.
    'suite',
    // exec.service (docs/runtime/e2e-suites.md section 4, 6.x): a command that runs in the named compose service's container
    // instead of the recipe's public one (the suite's `service:`). A cell's strict decoder refuses a field it does not know, so
    // the hub sends it only to a cell that names this; only a driver that runs the project's own containers names it. At the
    // end, like the features before it, so an older hub's trim drops it first.
    'execService',
    // claim.acquire skipBake (a base built cold to confirm a PR's boot failure): the claim takes no bake, no pool machine and
    // no shared image, and builds from the recipe at its commit. The hub sends the field only to a cell that names this, and
    // the worker keeps its verdict as before for a cell that does not. At the end, like the features before it.
    'skipBake',
    // step.result services (a probe that got no HTTP answer): the compose services that have exited, each with its exit
    // code and the last lines it logged, redacted like the failure bundle, so a ready check ends at once on an app that
    // died instead of polling to its timeout. Cell to hub: sent only to a hub whose hello ack accepts it. At the end,
    // like the features before it.
    'serviceStates',
    // claim.acquire recipe.filesMode 'fill_missing': the build files of a committed recipe, read at its commit, that the
    // cell lays into the checkout only where it has none (a PR cut before the recipe lacks them). A cell's strict decoder
    // refuses a field it does not know, so the hub sends the mode only to a cell that names this and sends no files to
    // the others, as before. At the end, like the features before it.
    'authoredFilesFill',
    // The shared image store (docs/runtime/shared-image-store.md): claim.acquire imageStore (a short-lived, scoped
    // credential for the org's store and the digests of the PR image a suite shard pulls instead of building),
    // claim.renew imageStoreGrant (the same credential renewed), and the cell's image.pushed (the digest of the PR
    // image it pushed). The hub sends the fields only to a cell that names it and the cell sends image.pushed only to
    // a hub that accepts it. At the end, like the features before it.
    'imageStore',
    // A setup claim's ceiling of HARD_EXPIRY_MINUTES.setup (75 min) instead of the 45 a cell before it enforces
    // (apps/runtime-cell acquire.go hardCeiling): a cold template seed of a heavy repository outlives 45. The hub gives a
    // setup the longer ceiling only on a cell that names this, and the older 45 elsewhere, so hub and cells upgrade in
    // any order. At the end, like the features before it.
    'longSetup',
    // claim.progress phase 'workload_state' (cell to hub): while a claim is ready the cell watches its compose services
    // (OOM kill, exit code, restarts) and the claim's cgroup oom_kill count, and sends one frame per change, so a shard
    // whose app dies shows it to the hub. Sent only to a hub whose hello ack accepts it. At the end, like the features
    // before it.
    'workloadWatch',
    // The cell runs with -dev (unpinned images, personal git tokens kept, extraction without a netns). Cell to hub,
    // a name and no field, so any hub reads the hello: an older hub ignores the unknown name, a newer one refuses the
    // cell unless the hub runs in dev itself (RUNTIME_DEV_ALLOW_INSECURE_CELLS=1). A cell that does not name it counts
    // as not dev, so current fleets keep working. At the end, like the features before it: an older hub's trim drops it first.
    'devCell',
    // image.bake_failed (cell to hub: a bake the hub accepted ended without an image, with a reason word) and the
    // cell.seal ack's bakeImagesKept (how many baked images the cell holds as tarballs for the saved disk). Sent only to
    // a hub whose hello ack accepts it: an older hub's strict decoder refuses the message and the ack field. At the end,
    // like the features before it.
    'bakeOutcome',
    // claim.ready timing.buildSteps.buildCache[].manifests and manifestFiles (cell to hub): the digest of the dependency
    // manifests one service's build read and how many files it hashed, so the template build and a PR build of one
    // environment can be compared. Sent only to a hub whose hello ack accepts it: an older hub's strict decoder refuses
    // the field. At the end, like the features before it.
    'buildManifests',
    // claim.acquire and sandbox.acquire secretsToken (docs/runtime/sandbox.md "Secrets: OpenBao"): the OpenBao token the
    // hub minted for this claim, whose policy reads the claim's org alone. A cell that names it holds no OpenBao
    // identity of its own on the shared store; one that does not (an older cell, or a dedicated cell with a static
    // AppRole) gets the secrets without a token. A strict decoder refuses the field, so the hub sends it only to a cell
    // that names this. At the end, like the features before it.
    'secretToken',
    'environmentBindings',
    // step.result browserRefusal (cell to hub): why a browser probe round could not play (a closed category, never the
    // page's URL), so the Run report says why instead of "inconclusive". Sent only to a hub whose hello ack accepts it: an
    // older hub's strict decoder refuses the field. At the end, like the features before it.
    'browserRefusal',
    // claim.memory (cell to hub): the memory a claim actually used, read from its cgroup budget when the cell tears it
    // down (the kernel's peak of the whole claim, the build included, and the largest working set seen while it was
    // ready), so a claim can later be sized from what its environment used instead of a fixed default. Numbers only.
    // Sent only to a hub whose hello ack accepts it: an older hub's strict decoder refuses the message. At the end,
    // like the features before it.
    'claimMemoryPeak',
    // The cell reaches OpenBao through the hub (/cells/vault, apps/runtime/src/hub/gateway/vault-relay.ts) and not
    // directly: its TLS to OpenBao runs inside a WebSocket the hub pipes to the configured OpenBao address only. Named by a
    // cell started with -openbao-via-hub; the hub then knows a refused relay stream is that cell's only way to secrets.
    // At the end, like the features before it.
    'vaultRelay',
    // evidence.uploads[].form (hub to cell): the cell POSTs a grant that carries a form (an S3 POST policy that bounds
    // the body) as multipart. A cell released before form grants refuses the whole probe frame on the unknown key, so
    // the probe never runs: the hub sends a form grant only to a cell that names this (evidenceRequestFor) and leaves
    // it out otherwise; a PUT grant goes either way. At the end, like the features before it.
    'uploadForm',
    // claim.acquire repoSource 'hub' (and repos[].repoSource): the cell downloads the commit's tarball from the hub
    // (/cells/source on its mTLS identity) and gets no download token. The hub sends it only to a cell that names this
    // and refuses the claim otherwise (source_unavailable). At the end, like the features before it.
    'hubSource',
    // claim.acquire repoSource 'link' (and repos[].repoSource) with repoSourceUrl: the cell downloads the commit's
    // archive from the forge's own short-lived signed URL (SOURCE_LINK_HOST only, no Authorization, no redirect),
    // so the bytes never cross the hub. The hub sends it only to a cell that names this and refuses the claim
    // otherwise (source_unavailable). At the end, like the features before it.
    'linkSource',
    // image.bake_failed detail (cell to hub): the bake's error text, redacted with the setup claim's known values and the
    // token patterns, then clipped (MAX_BAKE_FAILURE_DETAIL), so the cause outlives the host the fleet deletes after a
    // failed bake. Sent only to a hub whose hello ack accepts it: an older hub's strict decoder refuses the field. At the
    // end, like the features before it.
    'bakeFailureDetail',
    // claim.acquire submodules (recipe `submodules`): the git submodules the recipe lists, each at the commit the claim's
    // commit pins, with a download token for its own repository; the cell fetches each into its path after the
    // repository. The hub sends the field only to a cell that names this and refuses the claim otherwise, so it never
    // boots with an empty submodule directory. At the end, like the features before it.
    'submodules',
    // session.open and step.result session (docs/runtime/environment-login.md "Learned login"): the cell signs a runtime
    // claim in as a test account's role with a learned script, swapping its placeholders inside the cell, and keeps the
    // session for that role's probes and explorations. The hub sends the frame, a login binding, a browser probe's or an
    // exploration's role, and a placeholder only to a cell that names it. At the end, like the features before it.
    'loginSessions',
    // probe.run hold and step.result held (contracts/probe-given.ts captures): a value a setup request answered that the
    // redaction masks (a session token) is kept in the cell and written into the later probes there, so it never leaves
    // the machine. The hub drops a capture for a cell that does not name it and refuses a fill. At the end, like the
    // features before it.
    'heldValues',
    // step.result probe.browser.steps[].page (the route shape of the page a step left the browser on) and the step error
    // `covered` (a click another element was over). Cell to hub, sent only to a hub whose hello ack accepts it: an older
    // hub's strict decoder refuses both, so for it the page is dropped and `covered` is `not_found`, as before. At the end,
    // like the features before it.
    'browserStepPage',
    // claim.source and step.result source: the base claim's checkout is listed, read and searched on the machine, so the
    // planner reads the code there instead of over the Git platform's API. The hub sends the frame only to a cell that
    // names it; the worker reads the platform otherwise. At the end, like the features before it.
    'claimSource',
    // A commit of a SHA-256 repository (64 hex characters) wherever a frame names one (claim.acquire, its repos and
    // submodules, image.bake). A cell released before it refuses the frame, so the hub sends such a commit only to a cell
    // that names this and refuses the claim otherwise. At the end, like the features before it.
    'sha256Commits',
] as const;
export type CellFeature = (typeof CELL_FEATURES)[number];

/**
 * The most features a hub before the 64 limit accepts in a hello. After such
 * a hub refuses a longer hello, the cell's next one keeps only the oldest
 * features it names, at most this many (agent.go trimForOlderHub), until
 * every hub accepts 64. So a new feature always goes at the end of
 * CELL_FEATURES: the trim drops from the end.
 */
export const HELLO_FEATURES_OLDER_HUB_MAX = 32;

/** Why a bake that was accepted ended with no image (image.bake_failed): the 90 min bake ceiling, the driver's cleanup that is still pending, any other error. */
export const BAKE_FAILURE_REASONS = ['timeout', 'cleanup_pending', 'error'] as const;
export type BakeFailureReason = (typeof BAKE_FAILURE_REASONS)[number];

/** The most characters of a failed bake's error text (image.bake_failed detail, feature bakeFailureDetail; the cell.seal nack message). */
export const MAX_BAKE_FAILURE_DETAIL = 512;

/**
 * claim.exercised (feature exercisedLines): which of the PR's changed lines
 * the PR side ran during the probes. The worker names the changed executable
 * lines (repository-relative paths, new-side line numbers); the cell answers
 * line counts per file and never the coverage itself, which stays in the
 * claim.
 */
export const EXERCISED_LINES_LIMITS = { files: 200, linesPerFile: 2_000, maxLine: 1_000_000 } as const;
export const EXERCISED_LANGUAGES = ['node', 'unsupported'] as const;
export const EXERCISED_FILE_STATUSES = ['measured', 'unknown'] as const;
/**
 * Why a file is unknown:
 *   - no_coverage_written: no service of the claim wrote coverage.
 *   - not_loaded_unproven: no script or source map maps to the file, and no
 *     other file of the claim mapped (nothing proves the mapping works).
 *   - unmapped_source: a script maps to the file but its coverage could not
 *     be read back to its lines (a source map that does not decode).
 *   - unsupported_language: not a JS or TS file.
 *   - unsupported_driver: the claim's driver cannot collect coverage.
 *   - coverage_too_large: the coverage the claim wrote is past the cell's bound.
 */
export const EXERCISED_UNKNOWN_REASONS = ['no_coverage_written', 'not_loaded_unproven', 'unmapped_source', 'unsupported_language', 'unsupported_driver', 'coverage_too_large'] as const;
const exercisedPath = z.string().min(1).max(1_024).regex(UPLOAD_PATH);
const exercisedCount = z.number().int().min(0).max(EXERCISED_LINES_LIMITS.linesPerFile);
export const ExercisedRequestSchema = z.strictObject({
    files: z
        .array(
            z.strictObject({
                path: exercisedPath,
                lines: z.array(z.number().int().min(1).max(EXERCISED_LINES_LIMITS.maxLine)).min(1).max(EXERCISED_LINES_LIMITS.linesPerFile),
            }),
        )
        .min(1)
        .max(EXERCISED_LINES_LIMITS.files),
});
export type ExercisedRequest = z.infer<typeof ExercisedRequestSchema>;
export const ExercisedResultSchema = z.strictObject({
    language: z.enum(EXERCISED_LANGUAGES),
    files: z
        .array(
            z.strictObject({
                path: exercisedPath,
                changedLines: exercisedCount,
                exercisedLines: exercisedCount.nullable(),
                status: z.enum(EXERCISED_FILE_STATUSES),
                reason: z.enum(EXERCISED_UNKNOWN_REASONS).optional(),
            }),
        )
        .max(EXERCISED_LINES_LIMITS.files),
});
export type ExercisedResult = z.infer<typeof ExercisedResultSchema>;

/**
 * claim.source (feature claimSource): the repository at the base commit, read
 * from the checkout the base claim booted from. `answerBytes` is what one
 * answer carries, counted as the JSON of the frame (1 MiB at most): the caller
 * asks again for what was left out. `grep` answers the files that hold the
 * text, never their lines: the worker reads those files, hides their secrets
 * and picks the lines.
 */
export const CLAIM_SOURCE_LIMITS = { paths: 50, readBytes: 384 * 1024, answerBytes: 640 * 1024, treePage: 10_000, treePaths: 500_000, matches: 2_000, minText: 3, maxText: 200, grepMs: 30_000 } as const;
export const CLAIM_SOURCE_OPS = ['tree', 'files', 'grep'] as const;
const sourcePath = z.string().min(1).max(1_024);
export const ClaimSourceRequestSchema = z
    .strictObject({
        op: z.enum(CLAIM_SOURCE_OPS),
        // tree: where the page starts.
        offset: z.number().int().min(0).max(CLAIM_SOURCE_LIMITS.treePaths).optional(),
        // files: which ones, and the most bytes of each.
        paths: z.array(sourcePath.regex(UPLOAD_PATH)).min(1).max(CLAIM_SOURCE_LIMITS.paths).optional(),
        maxBytes: z.number().int().min(1).max(CLAIM_SOURCE_LIMITS.readBytes).optional(),
        // grep: one line of literal text, never a pattern; `path` a directory to search under.
        text: z.string().min(CLAIM_SOURCE_LIMITS.minText).max(CLAIM_SOURCE_LIMITS.maxText).optional(),
        path: sourcePath.regex(UPLOAD_PATH).optional(),
        ignoreCase: z.boolean().optional(),
    })
    // Mirrored by the cell's codec (checkClaimSource).
    .superRefine((r, ctx) => {
        if (r.op === 'files' && (!r.paths || r.maxBytes === undefined)) ctx.addIssue({ code: 'custom', message: 'files names paths and maxBytes', path: ['paths'] });
        if (r.op === 'grep' && r.text === undefined) ctx.addIssue({ code: 'custom', message: 'grep names a text', path: ['text'] });
    });
export type ClaimSourceRequest = z.infer<typeof ClaimSourceRequestSchema>;
export const ClaimSourceResultSchema = z.strictObject({
    // tree: one page. grep: the files that hold the text.
    paths: z.array(sourcePath).max(CLAIM_SOURCE_LIMITS.treePage).optional(),
    // tree: where the next page starts; absent on the last one.
    next: z.number().int().min(1).max(CLAIM_SOURCE_LIMITS.treePaths).optional(),
    // files: each path settled, in the order asked; text absent when there is no such
    // regular text file. `cut`: the text is not whole, or, with no text, the file is there and could not be read.
    files: z.array(z.strictObject({ path: sourcePath, text: z.string().max(CLAIM_SOURCE_LIMITS.readBytes).optional(), cut: z.boolean().optional() })).max(CLAIM_SOURCE_LIMITS.paths).optional(),
    // grep: how many files were read. tree and grep: `truncated` says the answer is not whole (a bound, or something that could not be read).
    scanned: z.number().int().min(0).optional(),
    truncated: z.boolean().optional(),
});
export type ClaimSourceResult = z.infer<typeof ClaimSourceResultSchema>;

/**
 * The optional fields a cell may send that a hub older than them refuses
 * (its decoder is strict). A cell names the feature in hello; a hub that
 * accepts the field echoes the name in the hello ack's `accepts`, and only
 * then does the cell send it. An older hub ignores the unknown name and acks
 * without `accepts`, so it never sees the field; an older cell never names
 * it, so it never gets an ack with `accepts` it would refuse.
 */
export const HUB_ACCEPTED_FEATURES = ['readyBuildSteps', 'bootPhases', 'cellMemory', 'timedRequests', 'serviceLogs', 'dbEffects', 'outboundCalls', 'execCast', 'browser', 'browserExplore', 'readyStart', 'buildStateEvicted', 'snapshots', 'hostHardening', 'buildStateRebuildCost', 'bakeShare', 'sandboxPool', 'buildStateDiskFacts', 'serviceStates', 'imageStore', 'workloadWatch', 'bakeOutcome', 'buildManifests', 'browserRefusal', 'claimMemoryPeak', 'bakeFailureDetail', 'loginSessions', 'heldValues', 'browserStepPage'] as const satisfies readonly CellFeature[];
export type HubAcceptedFeature = (typeof HUB_ACCEPTED_FEATURES)[number];

/** What a hello ack's `accepts` names: the cell's features this hub accepts fields of. Empty: send `accepts` not at all. */
export function hubAccepts(cellFeatures: readonly string[] | undefined): HubAcceptedFeature[] {
    return HUB_ACCEPTED_FEATURES.filter((f) => cellFeatures?.includes(f));
}

/** claim.ready start: how a claim's workload came to be. template and session only to a hub that accepts snapshots. */
export const CLAIM_STARTS = ['cold', 'pool', 'bake', 'template', 'session'] as const;
export type ClaimStart = (typeof CLAIM_STARTS)[number];

/**
 * Memory snapshots of a microVM (feature snapshots,
 * docs/runtime/isolation-p3-snapshots.md):
 *   - template: a setup's machine that ran no PR code and was handed no
 *     secret; many machines of its org start from it; its source ends.
 *   - session: one machine set aside, restored once.
 *   - round: a claim's own machine at its first ready state, restored on
 *     each machine.reset of that claim, deleted with it; never a template.
 */
export const SNAPSHOT_PURPOSES = ['template', 'session', 'round'] as const;
export type SnapshotPurpose = (typeof SNAPSHOT_PURPOSES)[number];
/** A snapshot's id: random, made by the cell. */
export const SnapshotIdSchema = z.string().regex(/^ksn-[0-9a-f]{32}$/);
/** What a template is kept under for its org (a repository, a tool set): the newest one of a key replaces the others. */
export const SnapshotKeySchema = z.string().regex(/^[a-z0-9][a-z0-9._:-]{0,127}$/);

/**
 * Tool layers (feature toolLayers). The id becomes the mount path
 * /opt/kcli/<id> inside a sandbox, so it is a short safe name: lower case
 * letters, digits and hyphens, starting with a letter, no dot, no slash.
 */
export const TOOL_LAYER_ID_PATTERN = /^[a-z][a-z0-9-]{0,31}$/;
export const TOOL_LAYER_KEY_PATTERN = /^[a-f0-9]{64}$/;
/** The most layers one review mounts. */
export const MAX_TOOL_LAYERS = 8;
/** The most argv words of a layer build's install command, and the longest one. */
export const MAX_LAYER_BUILD_ARGV = 64;
export const MAX_LAYER_BUILD_ARG = 512;
export const TOOL_LAYER_INSTALLERS = ['npm', 'pnpm'] as const;
const ToolLayerIdSchema = z.string().regex(TOOL_LAYER_ID_PATTERN);
const ToolLayerKeySchema = z.string().regex(TOOL_LAYER_KEY_PATTERN);

/** One layer a review asks to mount: the key the provider computed and the id it mounts under. */
export const ToolLayerRefSchema = z.strictObject({ key: ToolLayerKeySchema, id: ToolLayerIdSchema });
export type ToolLayerRef = z.infer<typeof ToolLayerRefSchema>;

/**
 * What a builder claim runs: the API's install plan (the cell validates it
 * again, in Go), the binary the layer must hold and the one registry host the
 * builder may reach.
 */
export const LayerBuildSchema = z.strictObject({
    key: ToolLayerKeySchema,
    id: ToolLayerIdSchema,
    installer: z.enum(TOOL_LAYER_INSTALLERS),
    argv: z.array(z.string().min(1).max(MAX_LAYER_BUILD_ARG)).min(1).max(MAX_LAYER_BUILD_ARGV),
    binary: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/),
    registry: hostname,
});
export type LayerBuild = z.infer<typeof LayerBuildSchema>;

/**
 * One CLI install a caller plans (the custom agent's provider): what a layer
 * would be built from, before any cell is chosen. The key needs the chosen
 * cell's image digest and arch, so the hub computes it (computeToolLayerKey)
 * and the cell is sent {key, id}; the same plan is the layerBuild of a builder.
 */
export const ToolLayerPlanSchema = LayerBuildSchema.omit({ key: true });
export type ToolLayerPlan = z.infer<typeof ToolLayerPlanSchema>;

/** The cell's answer for one requested layer in claim.ready. */
export const ToolLayerStateSchema = z.strictObject({
    id: ToolLayerIdSchema,
    state: z.enum(['hit', 'miss']),
    // Why a miss (no_key, corrupt, evicted, disabled, no_image_digest...): a short code, never text.
    reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
    // Only on a miss: the cell asks for a builder claim for this key (its second miss within 7 days, U9).
    build: z.literal(true).optional(),
    // Only on a hit: where the CLI is under /opt/kcli/<id>, its interpreter and the layer's digest.
    binaryPath: z.string().min(1).max(1_024).optional(),
    interpreter: z.string().min(1).max(256).optional(),
    digest: ToolLayerKeySchema.optional(),
});
export type ToolLayerState = z.infer<typeof ToolLayerStateSchema>;

/** Why a sandbox.acquire's layer fields do not go together, or undefined (the Go cell's refine says the same). */
export function sandboxToolLayerError(b: { toolLayers?: { id: string; key: string }[]; layerBuild?: unknown; prepares?: boolean; templateKey?: string; resumeFrom?: string; secrets?: unknown[] }): string | undefined {
    if (b.layerBuild !== undefined) {
        if (b.secrets?.length) return 'a layer builder is handed no secret';
        if (b.templateKey || b.resumeFrom || b.prepares) return 'a layer builder neither prepares, starts from a template nor resumes a session';
        if (b.toolLayers?.length) return 'a layer builder mounts no layer';
    }
    const ids = new Set<string>();
    for (const l of b.toolLayers ?? []) {
        if (ids.has(l.id)) return `layer id ${l.id} twice`;
        ids.add(l.id);
    }
    return undefined;
}

/** Why a sandbox.acquire's snapshot fields do not go together, or undefined (the Go cell's refine says the same). */
export function sandboxSnapshotError(b: { prepares?: boolean; templateKey?: string; resumeFrom?: string; secrets?: unknown[] }): string | undefined {
    if (b.prepares && !b.templateKey) return 'a sandbox that prepares a template names its templateKey';
    if (b.prepares && b.secrets?.length) return 'a sandbox that prepares a template is handed no secret';
    if (b.resumeFrom && (b.prepares || b.templateKey)) return 'a sandbox resumes a session or starts from a template, not both';
    return undefined;
}

/** What a cell keeps at rest for an org that org.purge removes (a kind is added with the feature that stores it). */
export const ORG_PURGE_DATA_KINDS = ['toolLayers'] as const;

const CellFeatureNameSchema = z.string().regex(/^[a-z][A-Za-z0-9]{0,63}$/);

/** The features of a hello this hub knows, once each; a name it does not know is a newer cell's, ignored. */
export function knownCellFeatures(names: readonly string[] | undefined): CellFeature[] {
    return CELL_FEATURES.filter((f) => names?.includes(f));
}

/**
 * claim.ready timing.buildSteps: where the boot's image builds spent their
 * time, as BuildKit measured each step. Counts over every build of the boot,
 * and its slowest steps that ran (not cached), slowest first. A step's name
 * is its Dockerfile line, redacted by the cell and cut to 160 bytes; no
 * output of a step is ever sent.
 */
const stepCount = z.number().int().min(0).max(100_000);
/**
 * What a build's registry cache did, one entry per service built (the field
 * `buildCache` of buildSteps). Say it so a cache that silently stops working
 * shows at the hub instead of as slow builds:
 *   - input: where the build started from. cold: no BuildKit state, the
 *     registry cache is its only cache; state_seed: the setup's own state;
 *     state_overlay: a Run's disposable overlay of that state; none: a local
 *     cache input the registry plays no part in.
 *   - imported: hit = the registry cache was attached and at least one step
 *     came from a cache (CACHED); not_found = the import step said the cache
 *     is not there, or was read and no step used it; error = the import
 *     failed for another reason, or the builder printed nothing of it; off =
 *     no import was attached.
 *   - exported: landed = the cache manifest was in the registry when the
 *     build ended (the cell asked it, BuildKit's own "done" is not proof:
 *     export runs with ignore-error); failed = an export was attached and no
 *     manifest was found; off = no export was attached.
 */
export const BuildCacheSchema = z.strictObject({
    input: z.enum(['cold', 'state_seed', 'state_overlay', 'none']),
    imported: z.enum(['hit', 'not_found', 'error', 'off']),
    exported: z.enum(['landed', 'failed', 'off']),
    // Feature buildManifests: the first 16 hex characters of the digest of the dependency manifests the build read (package.json, lockfiles...)
    // and how many files that took. Two builds of one environment with equal digests should share their install step's cache.
    manifests: z.string().regex(/^[0-9a-f]{16}$/).optional(),
    manifestFiles: z.number().int().min(0).max(200_000).optional(),
});
export type BuildCache = z.infer<typeof BuildCacheSchema>;
export const MAX_BUILD_CACHE = 64;
export const BuildStepsSchema = z.strictObject({
    steps: stepCount,
    done: stepCount,
    cached: stepCount,
    errored: stepCount,
    slowest: z
        .array(z.strictObject({ service: z.string().min(1).max(128), name: z.string().min(1).max(160), ms }))
        .max(8),
    // Per service. Only inside buildSteps, so only to a hub that accepts readyBuildSteps.
    buildCache: z
        .array(BuildCacheSchema.extend({ service: z.string().min(1).max(128) }))
        .max(MAX_BUILD_CACHE)
        .optional(),
});
export type BuildSteps = z.infer<typeof BuildStepsSchema>;

/**
 * claim.ready timing.phases and claim.failed phases: where the boot spent its
 * time, in words a person reads at a glance ("yarn install", "export layers",
 * "pull image", "compose up", "first healthy"), slowest first, at most 8.
 * Phases of the same name across services are added up. A name comes from a
 * Dockerfile line the cell already redacted, cut to 48 bytes. running: the
 * phase had not ended when the boot stopped (claim.failed only).
 */
export const BootPhasesSchema = z
    .array(z.strictObject({ name: z.string().min(1).max(48), ms, running: z.literal(true).optional() }))
    .max(8);
export type BootPhases = z.infer<typeof BootPhasesSchema>;

const URL_HOST = `(https://${DNS_HOST}|http://(localhost|127\\.0\\.0\\.1|[A-Za-z0-9-]+))(:[0-9]{1,5})?/[A-Za-z0-9_./-]*`;

/**
 * A URL the worker signed in its query (a read of one evidence object, or a
 * PUT grant): https to a DNS name, or plain http to a local name only (never
 * an IP literal, so it cannot point the cell at a metadata address).
 */
const SignedUrlSchema = z
    .string()
    .max(4_096)
    .regex(new RegExp(`^${URL_HOST}\\?[A-Za-z0-9_=&%.-]*$`));

/**
 * One upload grant (EVIDENCE-CAPTURE-DESIGN "Transport and storage"): where
 * the cell sends one artifact, with which content type and at most how many
 * bytes, until when. Without `form`, a PUT to a URL carrying the worker's
 * signature (the evidence server). With `form`, a multipart POST of those
 * fields and then the file to the bucket's URL (an S3 POST policy: the
 * signed policy pins the key and type and bounds the size, so the store
 * refuses a larger body). Same host rule either way.
 */
export const UploadGrantSchema = z
    .strictObject({
        type: z.enum(EVIDENCE_UPLOAD_TYPES),
        url: z
            .string()
            .max(4_096)
            .regex(new RegExp(`^${URL_HOST}(\\?[A-Za-z0-9_=&%.-]*)?$`)),
        form: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/), z.string().min(1).max(8_192)).optional(),
        contentType: z.enum(EVIDENCE_CONTENT_TYPES),
        maxBytes: z.number().int().min(1).max(20 * 1_024 * 1_024),
        expiresAt: z.iso.datetime(),
    })
    .refine((g) => !!g.form || SignedUrlSchema.safeParse(g.url).success, { message: 'a PUT grant carries its signature in the query', path: ['url'] })
    .refine((g) => !g.form || Object.keys(g.form).length <= 16, { message: 'a form grant has at most 16 fields', path: ['form'] });
export type UploadGrantBody = z.infer<typeof UploadGrantSchema>;

/** What a step asks the cell to capture around it; each is one hello feature (EVIDENCE_CAPTURE_FEATURE). */
export const EVIDENCE_CAPTURES = ['logs', 'db', 'outbound', 'cast', 'browser'] as const;
export type EvidenceCapture = (typeof EVIDENCE_CAPTURES)[number];

export const EVIDENCE_CAPTURE_FEATURE: Record<EvidenceCapture, CellFeature> = {
    logs: 'serviceLogs',
    db: 'dbEffects',
    outbound: 'outboundCalls',
    cast: 'execCast',
    browser: 'browser',
};

/** The capture an upload type belongs to: the browser runner's artifacts (screenshots, video, trace, HAR, pixel diffs) are `browser`. */
export function captureOfUpload(type: EvidenceUploadType): EvidenceCapture {
    if (type === 'logs' || type === 'db' || type === 'cast') return type;
    return 'browser';
}

/** The feature a cell must name to be sent a grant of this type. */
export function uploadFeatureOf(type: EvidenceUploadType): CellFeature {
    return EVIDENCE_CAPTURE_FEATURE[captureOfUpload(type)];
}

/**
 * One screenshot of the baseline round (main's first healthy round of a
 * browser probe): the step that took it, its N in screenshot-N, and a read
 * URL the worker signed for that exact object, under the same host rule as
 * an upload grant. The cell diffs the screenshot its own round took at the
 * same step against it, never another step's.
 */
export const BaselineScreenshotSchema = z.strictObject({
    step: z.number().int().min(0).max(99),
    screenshot: z.number().int().min(0).max(9),
    url: SignedUrlSchema,
});
export type BaselineScreenshot = z.infer<typeof BaselineScreenshotSchema>;

export const EvidenceRequestSchema = z.strictObject({
    capture: z.array(z.enum(EVIDENCE_CAPTURES)).max(EVIDENCE_CAPTURES.length),
    uploads: z.array(UploadGrantSchema).max(32).optional(),
    // browser: the baseline round's screenshots to diff against; absent on the baseline round itself.
    baseline: z.array(BaselineScreenshotSchema).max(10).optional(),
});
export type EvidenceRequest = z.infer<typeof EvidenceRequestSchema>;

/**
 * The part of a step's evidence request a cell with these features decodes
 * and can do; undefined when nothing is left (the field is then not sent).
 * A form grant goes only to a cell that names uploadForm: without it the
 * capture still runs, its artifact is not uploaded.
 */
export function evidenceRequestFor(features: readonly string[] | undefined, req: EvidenceRequest | undefined): EvidenceRequest | undefined {
    if (!req) return undefined;
    const has = (f: CellFeature | undefined) => !!f && !!features?.includes(f);
    const capture = [...new Set(req.capture)].filter((c) => has(EVIDENCE_CAPTURE_FEATURE[c]));
    const uploads = (req.uploads ?? []).filter((u) => has(uploadFeatureOf(u.type)) && capture.includes(captureOfUpload(u.type)) && (!u.form || has('uploadForm')));
    const baseline = capture.includes('browser') ? (req.baseline ?? []) : [];
    if (capture.length === 0) return undefined;
    return { capture, ...(uploads.length ? { uploads } : {}), ...(baseline.length ? { baseline } : {}) };
}

export const BlockerKindSchema = SharedBlockerKindSchema;
export { BLOCKER_KINDS };

/**
 * What the cell collects when a setup claim fails (§11 runbook "Setup falha e
 * o Blocker não explica"), redacted like any other output (S-51). The cell
 * keeps it under the frame limit by dropping the oldest log lines first.
 */
/** A compose service that exited, as a probe that got no answer reports it (step.result services). */
export const ExitedServiceSchema = z.strictObject({
    name: z.string().min(1).max(128),
    state: z.string().max(128),
    exitCode: z.number().int().min(0).max(255),
    logTail: z.array(z.string().max(LOG_LINE_MAX)).max(100),
});
export type ExitedService = z.infer<typeof ExitedServiceSchema>;

/** probe.run hold (feature heldValues): the bounds of what one probe captures or is filled with. */
export const PROBE_HOLD_LIMITS = { values: 6, pathSegments: 32, keyChars: 200, valueBytes: 4_096 } as const;
const heldName = z.string().regex(/^[a-z][a-z0-9_]{0,31}$/);
/**
 * What the cell keeps of this probe's answer and what it writes into the request. `capture`: a value of the JSON body, by
 * its path; the cell keeps it only when the redaction would mask it, and names it in the result's `held`. `fill`: a
 * {{name}} of the request, with the value the step `from` held on this claim. Neither ever carries a value.
 */
export const ProbeHoldSchema = z.strictObject({
    capture: z
        .array(
            z.strictObject({
                name: heldName,
                /** The parsed path, one segment each: a key of an object or an index of an array, never both. */
                path: z.array(z.strictObject({ key: z.string().min(1).max(PROBE_HOLD_LIMITS.keyChars).optional(), index: z.number().int().min(0).max(999_999).optional() })).max(PROBE_HOLD_LIMITS.pathSegments),
            }),
        )
        .max(PROBE_HOLD_LIMITS.values)
        .optional(),
    fill: z.array(z.strictObject({ name: heldName, from: z.uuid() })).max(PROBE_HOLD_LIMITS.values).optional(),
});
export type ProbeHold = z.infer<typeof ProbeHoldSchema>;

export const BrowserRefusalSchema = z.enum(BROWSER_REFUSALS);
export type { BrowserRefusal };

export const FailureBundleSchema = z.strictObject({
    services: z
        .array(
            z.strictObject({
                name: z.string().min(1).max(128),
                state: z.string().max(128),
                logTail: z.array(z.string().max(LOG_LINE_MAX)).max(500),
            }),
        )
        .max(32),
    ports: z
        .array(
            z.strictObject({
                service: z.string().min(1).max(128),
                port: z.number().int().min(1).max(65_535),
                listening: z.boolean(),
            }),
        )
        .max(64),
    disk: z.array(z.strictObject({ path: z.string().min(1).max(256), totalBytes: z.number().int().min(0), freeBytes: z.number().int().min(0) })).max(8),
    deniedEgress: z
        .array(
            z.strictObject({
                host: z.string().max(256),
                port: z.number().int().min(1).max(65_535),
                at: z.iso.datetime(),
                // The platform deny list refused it (cloud storage, paste sites): no approval lifts it.
                platform: z.boolean().optional(),
            }),
        )
        .max(100),
    redactions: z.number().int().min(0),
    truncated: z.boolean(),
    collectedAt: z.iso.datetime(),
});

export type FailureBundle = z.infer<typeof FailureBundleSchema>;

/** The most memory a heartbeat may name, in MB (1 TiB): bounds every field of heartbeat memory. */
export const MAX_CELL_MEMORY_MB = 1_048_576;
const memoryMb = z.number().int().min(0).max(MAX_CELL_MEMORY_MB);

/**
 * heartbeat memory (ADR-070), in MB: what the cell may commit to claims (its
 * host memory less its reserve), what it has committed (every claim it
 * holds: a booting claim at its build size, a ready one at its ready size),
 * and the two sizes a claim that asks no machine size is counted at. A
 * sized claim is counted at its size while it boots, and at the smaller of
 * its size and readyMb once ready.
 */
export const HeartbeatMemorySchema = z.strictObject({
    allocatableMb: memoryMb,
    committedMb: memoryMb,
    bootMb: memoryMb,
    readyMb: memoryMb,
});
export type HeartbeatMemory = z.infer<typeof HeartbeatMemorySchema>;

/** The most blank sandboxes a heartbeat may name in sandboxPool. */
export const MAX_SANDBOX_POOL = 1_024;

/** heartbeat sandboxPool (feature sandboxPool): blank sandboxes the cell keeps warm, and how many are ready now. */
export const HeartbeatSandboxPoolSchema = z.strictObject({
    target: z.number().int().min(0).max(MAX_SANDBOX_POOL),
    ready: z.number().int().min(0).max(MAX_SANDBOX_POOL),
});

/** The most environments one heartbeat names in evictedBuildStates (the cell's ledger keeps as many). */
export const MAX_EVICTED_BUILD_STATES = 64;

/**
 * heartbeat evictedBuildStates: one environment whose build state the cell's
 * disk floor removed (evictedAt) and no setup of its default branch made
 * again. Ids only.
 */
export const EvictedBuildStateSchema = z.strictObject({
    orgId: id,
    environmentId: id,
    evictedAt: z.iso.datetime(),
    // Only to a hub whose hello ack accepts buildStateRebuildCost: how long the
    // build that made the state from none took, in seconds (at most a week);
    // absent when the cell never measured it.
    rebuildSeconds: z.number().int().min(1).max(604_800).optional(),
    // Only to a hub whose hello ack accepts buildStateDiskFacts: the bytes free on
    // the volume when the floor removed the state, and the floor the cell keeps.
    freeBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    floorBytes: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER).optional(),
});
export type EvictedBuildState = z.infer<typeof EvictedBuildStateSchema>;
const hostSwitch = z.enum(['on', 'off', 'unknown']);
/** What a microVM cell found of its host (cell feature hostHardening). */
export const HeartbeatHostSchema = z.strictObject({
    policy: z.enum(['shared', 'dedicated']),
    smt: hostSwitch,
    ksm: hostSwitch,
    swap: hostSwitch,
    vulnerable: z.array(z.string().regex(/^[a-z0-9_]{1,64}$/)).max(32),
    microcode: z.string().max(32).optional(),
});
export type HeartbeatHost = z.infer<typeof HeartbeatHostSchema>;

/**
 * hello capabilities (docs/runtime/isolation-architecture.md C2): what the
 * cell's machines can be, beside the isolation it runs claims under.
 *   - backends: the isolation backends the cell runs ("gvisor", later
 *     "firecracker"), plain names an older hub ignores.
 *   - snapshotMemory: a machine's memory can be snapshotted and restored.
 *   - nestedDocker: a workload can run containers (compose) in its machine.
 *   - kvm: the cell's host gives it /dev/kvm.
 *   - arch: the architecture its machines run.
 *   - maxSize: the largest size it grants one claim (hello maxClaimSize).
 *   - defaultSize: the size a claim that asks none runs at; a fractional
 *     default CPU count is announced by its whole part, as maxSize is. The
 *     hub records its vCPUs on such a claim (the usage report's vCPU·min).
 *   - sandboxSize: the size a code sandbox that asks none runs at and is
 *     counted at (its blank pool sandboxes are of it), within maxSize; absent
 *     from a cell that runs no sandboxes or is older than it. The hub admits
 *     such a sandbox at it, never at defaultSize (a Run's).
 *   - sandboxImageDigest: the sandbox image's content digest (feature
 *     toolLayers); a layer is built for and mounted only into that image.
 * Placement reads hello isolation; these say what a cell could offer next.
 */
export const HelloCapabilitiesSchema = z.strictObject({
    backends: z.array(z.string().regex(ISOLATION_BACKEND_NAME)).max(8),
    snapshotMemory: z.boolean(),
    nestedDocker: z.boolean(),
    kvm: z.boolean(),
    arch: z.enum(MACHINE_ARCHES),
    maxSize: MachineSizeSchema.optional(),
    defaultSize: MachineSizeSchema.optional(),
    sandboxSize: MachineSizeSchema.optional(),
    // The content digest of the sandbox image (feature toolLayers): what a
    // layer key is computed against. Absent: no layers on this cell.
    sandboxImageDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
});
export type HelloCapabilities = z.infer<typeof HelloCapabilitiesSchema>;

/**
 * One service image of a bake, as the cell pushed it to the org's registry
 * (feature bakeShare): the build fingerprint a claim matches it by and the
 * image manifest's digest, the only name a cell pulls it by.
 */
export const SharedImageSchema = z.strictObject({
    fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
});
export type SharedImage = z.infer<typeof SharedImageSchema>;
/** The most images one bake shares, and one claim.acquire names (a bake keeps at most 128 per generation; a recipe far fewer services). */
export const MAX_SHARED_IMAGES = 64;

/**
 * What a claim may do in the org's image store (feature imageStore): a bearer token the hub minted, scoped to the
 * named repositories and short-lived, held by the cell in memory and never given to a builder. The cell uses the
 * repository names as given and never builds one.
 */
export const IMAGE_STORE_SCOPES = ['main', 'pr', 'cache'] as const;
export const ImageStoreGrantSchema = z.strictObject({
    endpoint: z.url().max(512),
    prefix: z.string().min(1).max(128).regex(/^[a-z0-9]+(?:[._-][a-z0-9]+)*(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)*$/),
    token: z.string().min(1).max(4096),
    expiresAt: z.iso.datetime(),
    repos: z.array(z.strictObject({ scope: z.enum(IMAGE_STORE_SCOPES), name: z.string().min(1).max(256), pull: z.boolean(), push: z.boolean() })).min(1).max(8),
});
export type ImageStoreGrant = z.infer<typeof ImageStoreGrantSchema>;

export const MessageBodySchemas = {
    'hello': z.strictObject({
        versions: z.array(z.number().int().min(1)).min(1).max(16),
        driver: z.string().min(1).max(64),
        // 'none' is the dev-only local-docker driver; a hub refuses it unless
        // it runs with RUNTIME_DEV_ALLOW_INSECURE_CELLS=1.
        isolation: z.enum(CELL_ISOLATIONS),
        regions: z.array(z.string().max(64)).max(64),
        owner: z.enum(CELL_OWNERS),
        // The optional claim.acquire fields this cell decodes (CELL_FEATURES).
        // The hub sends a cell only the fields it named, so a newer hub never
        // breaks an older cell's strict decoder. Absent: none. Plain names,
        // not an enum, so a newer cell's feature an older hub does not know
        // is ignored by that hub instead of refusing the hello.
        // 64, not 32: CELL_FEATURES reached 32, and a hub must accept a longer
        // list before any cell sends one (the skew policy: hub first).
        features: z.array(CellFeatureNameSchema).max(64).optional(),
        // The largest size the cell grants one claim (its driver's maximum,
        // clamped to MACHINE_SIZE_LIMITS: no claim asks more). Absent: it
        // grants none, and the hub sends it no sized claim.
        maxClaimSize: MachineSizeSchema.optional(),
        // What the cell's machines can be (HelloCapabilitiesSchema). Absent: a
        // cell older than it; the hub places it by isolation alone.
        capabilities: HelloCapabilitiesSchema.optional(),
    }),
    'heartbeat': z.strictObject({
        claims: z.array(z.strictObject({ claimId: id, machines: z.number().int().min(0) })).max(1_024),
        freeSlots: z.number().int().min(0),
        // Only to a hub whose hello ack accepts cellMemory (ADR-070).
        memory: HeartbeatMemorySchema.optional(),
        // Only to a hub whose hello ack accepts buildStateEvicted: the cell's whole ledger, newest first.
        evictedBuildStates: z.array(EvictedBuildStateSchema).max(MAX_EVICTED_BUILD_STATES).optional(),
        // Only to a hub whose hello ack accepts hostHardening.
        host: HeartbeatHostSchema.optional(),
        // Only to a hub whose hello ack accepts sandboxPool: the warm pool of blank sandboxes. Absent: no pool, or an older cell.
        sandboxPool: HeartbeatSandboxPoolSchema.optional(),
    }),
    'claim.acquire': z.strictObject({
        orgId: id,
        environmentId: id,
        // The Run the claim serves, for the cell's per-claim logs only.
        runId: id.optional(),
        imageId: id,
        side: z.enum(['base', 'pr', 'setup']),
        sha: CommitShaSchema,
        consumer: z.enum(CLAIM_CONSUMERS),
        repo: RepoRefSchema,
        // Download token for this repo only, 1 h, contents:read (ADR-002, ADR-052).
        // Exactly one of repoToken and repoSource.
        repoToken: z.string().min(1).max(8_192).optional(),
        // Feature hubSource: the cell downloads the commit's tarball from the
        // hub (/cells/source on its mTLS identity) instead of the forge, for an
        // org whose only credential is a personal token the product keeps.
        // 'link' (feature linkSource): the forge's own short-lived signed archive URL, repoSourceUrl.
        repoSource: z.enum(REPO_SOURCE_KINDS).optional(),
        // With repoSource 'hub' only: the staged tarball's SHA-256 (hex) and size in bytes, checked by the cell.
        repoSourceSha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
        repoSourceSize: z.number().int().min(1).max(2 * 1_024 * 1_024 * 1_024).optional(),
        // With repoSource 'link' only: the signed URL (SOURCE_LINK_URL_PATTERN), pinned to `sha`; never logged or stored.
        repoSourceUrl: z.string().max(2_048).regex(SOURCE_LINK_URL_PATTERN).optional(),
        expose: ExposeListSchema,
        hardExpiresAt: z.iso.datetime(),
        // The lease the hub keeps for this claim (LEASE_TTL_MINUTES of its
        // consumer): the machines' first kodus:expires, so a boot longer than
        // the cell's own initial lease is not swept while it runs. Never past
        // hardExpiresAt; absent, the cell's initial lease applies.
        leaseExpiresAt: z.iso.datetime().optional(),
        // Keep the machines of a failed setup until hardExpiresAt for the
        // dev's agent to investigate (no verdict probes). Only a setup claim
        // that is not a PR may ask; the cell refuses it on any other claim.
        diagnosticHold: z.boolean().optional(),
        // A setup of the default branch: each build's cache becomes the
        // environment's as soon as the build finishes, not only at a bake, so
        // a setup that fails later (boot, health, its ceiling) leaves the next
        // one its layers. Only a setup claim that is not a PR may ask.
        seedsCache: z.boolean().optional(),
        // Feature skipBake: the claim builds from the recipe at its commit and
        // takes no bake of the environment, no pool machine and no shared image
        // (a base built cold, to confirm that a PR's boot failure is the PR's).
        // Only a base claim of a consumer that is not a setup may ask.
        skipBake: z.boolean().optional(),
        // The recipe the product read from the default branch (§6). The cell
        // boots with it, never with the checkout's copy (a PR could change
        // that one); content null: the default branch has none, so the
        // checkout's copy is removed. Absent: the cell reads the checkout.
        recipe: ClaimRecipeSchema.optional(),
        // The environment's approved outbound hosts (ADR-034) as the claim
        // starts: the policy the cell pushes before the build already has
        // them. An egress.policy later replaces the list, as on any claim.
        egressAllow: z.array(hostname).max(256).optional(),
        // Feature egressTiers: the approvals made as inspected (each host is
        // also in egressAllow), and false when the org turned the Kodus
        // recommended list off. Absent: no inspected approval, list on.
        egressInspect: EgressInspectListSchema.optional(),
        egressRecommended: z.boolean().optional(),
        // The environment's machine size for this claim's workload: the
        // memory and CPUs every build and service gets. The cell refuses a
        // size above the largest it grants (blocker resources/size_unavailable)
        // before it creates anything. Absent: the cell's default size.
        size: MachineSizeSchema.optional(),
        // The Run's canaries (ADR-043), one per slot at most: the cell
        // plants them in the workload (env and a credentials file), never
        // in a label, a log or anything it sends back.
        canaries: z.array(ClaimCanarySchema).max(CANARY_SLOTS.length).optional(),
        // The Run's drawn identifiers (feature runIdentity), the same on
        // both sides: every service's env (RUN_IDENTITY_ENV) and the hostname
        // of a service that names none. A cell ignores it on a setup claim.
        identity: ClaimRunIdentitySchema.optional(),
        // The other repositories of a multi-repository environment (feature
        // workspace), the claim's own repository being `repo`. Absent for an
        // environment of one repository.
        repos: z.array(ClaimRepoSchema).min(1).max(MAX_WORKSPACE_REPOSITORIES - 1).optional(),
        // The git submodules of the claim's own repository the recipe lists (feature submodules), fetched into their
        // paths after it. Absent: none.
        submodules: z.array(ClaimSubmoduleSchema).min(1).max(MAX_CLAIM_SUBMODULES).optional(),
        // The org's secrets by reference (feature secrets): the cell gives
        // each a placeholder in the machines' env, the injector swaps it for
        // the value on the secret's hosts. Never the PR side of a fork.
        environmentBindings: z.array(ClaimBindingSchema).min(1).max(128).optional(),
        bindingToken: ClaimSecretsTokenSchema.optional(),
        secrets: z.array(ClaimSecretSchema).min(1).max(MAX_CLAIM_SECRETS).optional(),
        // Feature secretToken: the token the injector reads these secrets with, for this claim only (sent only with secrets).
        secretsToken: ClaimSecretsTokenSchema.optional(),
        // Feature bakeShare: the environment's images another cell of the org
        // baked and pushed, by fingerprint and digest. The cell pulls one by
        // digest for a build whose fingerprint matches and that it holds no
        // image of, and builds as before on any failure. Never on a setup.
        sharedImages: z.array(SharedImageSchema).min(1).max(MAX_SHARED_IMAGES).optional(),
        // Feature imageStore: the grant for the org's store, and the images the PR's builder pushed (by fingerprint and
        // digest) that this claim pulls by digest instead of building. Absent digests: the claim builds as before.
        imageStore: z.strictObject({ grant: ImageStoreGrantSchema, prImages: z.array(SharedImageSchema).min(1).max(MAX_SHARED_IMAGES).optional() }).optional(),
    }).refine((b) => claimSecretsError(b.secrets) === undefined, {
        message: 'each secret once, its id the lower case of its name',
        path: ['secrets'],
    }).refine((b) => !!b.bindingToken === !!b.environmentBindings?.length && (!b.environmentBindings || b.consumer !== 'setup'), {
        message: 'environment bindings require claim authority on an execution claim',
        path: ['environmentBindings'],
    }).refine((b) => (b.environmentBindings ?? []).filter((e) => e.consumer === 'login').length <= MAX_ENVIRONMENT_ACCOUNTS, {
        message: `a claim carries at most ${MAX_ENVIRONMENT_ACCOUNTS} login bindings`,
        path: ['environmentBindings'],
    }).refine((b) => b.secretsToken === undefined || (b.secrets?.length ?? 0) > 0, {
        message: 'a secrets token goes with secrets',
        path: ['secretsToken'],
    }).refine((b) => !b.diagnosticHold || b.consumer === 'setup', {
        message: 'only a setup claim may ask for a diagnostic hold',
        path: ['diagnosticHold'],
    }).refine((b) => !b.seedsCache || (b.consumer === 'setup' && b.side !== 'pr'), {
        message: 'only a setup claim that is not a PR may seed the build cache',
        path: ['seedsCache'],
    }).refine((b) => !b.skipBake || (b.consumer !== 'setup' && b.side === 'base'), {
        message: 'only a base claim that is not a setup may skip the bake',
        path: ['skipBake'],
    }).refine((b) => claimReposError(b.repos) === undefined, {
        message: 'each repository of a claim has its own alias',
        path: ['repos'],
    }).refine((b) => (b.repoToken === undefined) !== (b.repoSource === undefined), {
        message: 'a claim has a download token or the hub source, exactly one',
        path: ['repoToken'],
    }).refine((b) => (b.repoSource === 'hub') === (b.repoSourceSha256 !== undefined && b.repoSourceSize !== undefined), {
        message: 'the hub source comes with its SHA-256 and size, and only with it',
        path: ['repoSourceSha256'],
    }).refine((b) => (b.repoSource === 'link') === (b.repoSourceUrl !== undefined) && (b.repoSourceUrl === undefined || sourceLinkCommit(b.repoSourceUrl) === b.sha), {
        message: 'the link source comes with its URL, pinned to the commit, and only with it',
        path: ['repoSourceUrl'],
    }),
    // A code sandbox (feature sandbox): the claim's network and one tool
    // container with an empty /workspace, under the claim's lease and
    // ceiling, no compose, no observer, no Run. Answered like claim.acquire:
    // ack, then claim.ready or claim.failed. The code comes in through
    // sandbox.op (a git fetch the caller runs), never from the cell.
    'sandbox.acquire': z.strictObject({
        orgId: id,
        hardExpiresAt: z.iso.datetime(),
        leaseExpiresAt: z.iso.datetime().optional(),
        // The hosts it may reach (the ones approved for sandboxes and the git
        // host the caller fetches from), on top of the cell's base list; never
        // an environment's approvals (G5).
        egressAllow: z.array(hostname).max(256).optional(),
        // Feature egressTiers, as in claim.acquire.
        egressInspect: EgressInspectListSchema.optional(),
        egressRecommended: z.boolean().optional(),
        size: MachineSizeSchema.optional(),
        // The org's secrets by reference (feature secrets), as in claim.acquire.
        secrets: z.array(ClaimSecretSchema).min(1).max(MAX_CLAIM_SECRETS).optional(),
        // Feature secretToken, as in claim.acquire.
        secretsToken: ClaimSecretsTokenSchema.optional(),
        // Feature snapshots. prepares: this sandbox makes its org's template
        // under templateKey (claim.snapshot template); the caller runs in it
        // only what a setup runs (no PR code), and it is handed no secret.
        // templateKey without prepares: start from the org's newest template
        // of that key when the cell holds one, else boot as usual (claim.ready
        // start says which). resumeFrom: a session snapshot of the org,
        // restored once.
        prepares: z.boolean().optional(),
        templateKey: SnapshotKeySchema.optional(),
        resumeFrom: SnapshotIdSchema.optional(),
        // Feature toolLayers. toolLayers: a review asks to mount these tool
        // layers read-only at /opt/kcli/<id>; claim.ready answers hit or miss
        // for each. layerBuild: a builder claim, which runs one CLI install
        // and hands the result to the cell's store; no caller gets sandbox.op
        // on it, and it takes no secret, template or session.
        toolLayers: z.array(ToolLayerRefSchema).min(1).max(MAX_TOOL_LAYERS).optional(),
        layerBuild: LayerBuildSchema.optional(),
    }).refine((b) => claimSecretsError(b.secrets) === undefined, {
        message: 'each secret once, its id the lower case of its name',
        path: ['secrets'],
    }).refine((b) => b.secretsToken === undefined || (b.secrets?.length ?? 0) > 0, {
        message: 'a secrets token goes with secrets',
        path: ['secretsToken'],
    }).refine((b) => sandboxSnapshotError(b) === undefined, {
        message: 'prepares needs a templateKey and no secrets; resumeFrom goes with neither',
        path: ['prepares'],
    }).refine((b) => sandboxToolLayerError(b) === undefined, {
        message: 'a layer builder takes no secret, template, session or layer; a layer id is named once',
        path: ['layerBuild'],
    }),
    // The claim's machines are up, the code is in and the observer answers.
    // The hub only marks a claim bound on this message, never on the ack of
    // claim.acquire (which only means "accepted, working on it").
    'claim.ready': z.strictObject({
        manifest: z.strictObject({
            services: z.array(z.strictObject({ name: z.string().min(1).max(128), health: z.enum(['ok', 'failed']) })).max(64),
            expose: ExposeListSchema,
            imageId: id,
            seedSha: z.string().min(1).max(128),
        }),
        observer: z.strictObject({ id, state: z.enum(['creating', 'ready', 'failed']) }),
        // How the workload came to be (CLAIM_STARTS): built and booted (cold), a ready
        // pool machine adopted (pool), or a base booted from a bake this cell made
        // (bake). Only to a hub whose hello ack accepts readyStart.
        start: z.enum(CLAIM_STARTS).optional(),
        // Feature toolLayers: one entry per layer the sandbox.acquire asked for.
        toolLayers: z.array(ToolLayerStateSchema).min(1).max(MAX_TOOL_LAYERS).optional(),
        // How long the claim took on the cell, in ms. prepareMs is the cell
        // agent's wall time from the ack of claim.acquire to this message
        // (network, machines, code, boot, egress); the rest are the driver's
        // boot phases when it measures them (local-docker BootReport: build =
        // setup + pull/build, up = up --wait, seed = migrate + seed, ready =
        // the recipe's health check, snapshot = copying the data volumes after
        // the first ready boot (data.reset: snapshot), boot = their sum).
        timing: z
            .strictObject({
                prepareMs: ms,
                bootMs: ms.optional(),
                buildMs: ms.optional(),
                upMs: ms.optional(),
                seedMs: ms.optional(),
                readyMs: ms.optional(),
                snapshotMs: ms.optional(),
                // Only to a hub whose hello ack accepts readyBuildSteps.
                buildSteps: BuildStepsSchema.optional(),
                // Only to a hub whose hello ack accepts bootPhases.
                phases: BootPhasesSchema.optional(),
            })
            .optional(),
    }),
    // The claim will never be ready; the cell has already cleaned it up.
    // With held: true the cell kept the machines for a diagnostic hold until
    // hardExpiresAt (only exec and claim.release are accepted on the claim).
    'claim.failed': z.strictObject({
        kind: BlockerKindSchema,
        signature: z.string().min(1).max(256),
        reason: z.string().max(CLAIM_FAILED_REASON_MAX),
        bundle: FailureBundleSchema.optional(),
        held: z.boolean().optional(),
        // Where the boot spent its time until it stopped; only to a hub whose
        // hello ack accepts bootPhases.
        phases: BootPhasesSchema.optional(),
    }),
    // imageStoreGrant (feature imageStore): the claim's store credential renewed with its lease, since a token is short.
    'claim.renew': z.strictObject({ leaseExpiresAt: z.iso.datetime(), imageStoreGrant: ImageStoreGrantSchema.optional() }),
    'claim.release': z.strictObject({}),
    // evidence: only to a cell whose hello names the feature of each capture (evidenceRequestFor).
    'browser.explore': z.strictObject({ stepId: z.uuid(), request: BrowserExploreRequestSchema }),
    // feature loginSessions: sign the runtime claim in as a role; answered by step.result session (never the session).
    'session.open': z.strictObject({ stepId: z.uuid(), request: SessionOpenRequestSchema }),
    'probe.run': z.strictObject({ stepId: z.uuid(), probe: ProbeSchema, evidence: EvidenceRequestSchema.optional(), hold: ProbeHoldSchema.optional() }),
    'exec': z.strictObject({
        suiteBindings: z.literal(true).optional(),
        stepId: z.uuid(),
        command: z.string().min(1).max(16_384),
        cwd: z.string().max(1_024).optional(),
        timeoutMs,
        stream: z.boolean().optional(),
        evidence: EvidenceRequestSchema.optional(),
        // feature workspace: the alias of another repository of the claim
        // whose code the command runs on; the cell runs it in the container
        // built from that repository. Absent: the claim's own repository.
        repository: z.string().regex(REPOSITORY_ALIAS_PATTERN).optional(),
        // feature execService: the compose service whose container the command
        // runs in (a service of the claim's project, public or not). A service
        // the project does not have is an error, never another container.
        // Absent: the recipe's public service.
        service: z.string().regex(EXEC_SERVICE_PATTERN).optional(),
    }),
    'upload': z.strictObject({
        stepId: z.uuid(),
        files: z
            .array(
                z.strictObject({
                    // Relative to the checkout, no `.` or `..` segment.
                    path: z.string().min(1).max(1_024).regex(UPLOAD_PATH),
                    contentRef: z.string().min(1).max(1_024),
                    // The read grant of contentRef the worker signed (an
                    // evidence read URL, at most 5 minutes, that one object
                    // only): the cell GETs it over its own path, never the machine.
                    // The upload grant's host rule: https to a DNS name, or http to
                    // a local name, never an IP literal (a metadata address).
                    url: SignedUrlSchema,
                    // The object's digest when the caller knows it: the cell refuses other bytes.
                    sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
                    mode: z.number().int().min(0).max(0o777).optional(),
                }),
            )
            .max(256),
    }),
    'exec.cancel': z.strictObject({ stepId: z.uuid() }),
    // One operation on a sandbox claim (exec or a file), hub to cell, and the
    // same frame cell to guest agent inside the machine.
    'sandbox.op': z.strictObject({ stepId: z.uuid(), op: SandboxOpCheckedSchema }),
    // The guest agent's answer to a sandbox.op (re), on its stream to the cell only.
    'guest.result': z.strictObject({ stepId: z.uuid(), result: SandboxResultSchema }),
    'machine.reset': z.strictObject({
        stepId: z.uuid(),
        snapshot: z.strictObject({
            // memory (feature snapshots): the claim's round snapshot, ref its id.
            kind: z.enum(['compose_volumes', 'disk', 'memory']),
            ref: z.string().min(1).max(1_024),
        }),
    }),
    // Keep the claim's workload machine as a memory snapshot (feature
    // snapshots). template and session end the machine (the claim keeps
    // only its network until released); round restores it at once from the
    // snapshot. Answered by step.result snapshot.
    'claim.snapshot': z.strictObject({ stepId: z.uuid(), purpose: z.enum(SNAPSHOT_PURPOSES) }),
    // After the probes, on the PR claim (feature exercisedLines): count the
    // changed lines its services ran. Answered by step.result exercised.
    'claim.exercised': z.strictObject({ stepId: z.uuid(), exercised: ExercisedRequestSchema }),
    // On the base claim (feature claimSource): list, read or search its checkout. Answered by step.result source.
    'claim.source': z.strictObject({ stepId: z.uuid(), source: ClaimSourceRequestSchema }),
    'step.result': z.strictObject({
        stepId: z.uuid(),
        executor: z.enum(['observer', 'vm']),
        imageId: id,
        vmHealth: z.enum(VM_HEALTH),
        exec: z
            .strictObject({
                exitCode: z.number().int(),
                stdout: z.string().max(STEP_EXEC_OUTPUT_MAX),
                stderr: z.string().max(STEP_EXEC_OUTPUT_MAX),
                truncated: z.boolean(),
                outputRef: z.string().optional(),
                durationMs: z.number().int().min(0),
                // execCast: the output as an asciicast v2 artifact, uploaded with the step's cast grant.
                refs: z.array(EvidenceRefSchema).max(4).optional(),
            })
            .optional(),
        probe: ProbeResultSchema.optional(),
        // feature serviceStates: the services that exited, on a probe that got no HTTP answer.
        services: z.array(ExitedServiceSchema).max(32).optional(),
        browserExploration: BrowserExploreResultSchema.optional(),
        // feature loginSessions: session.open's outcome (observer, nothing else).
        session: SessionOpenResultSchema.optional(),
        // feature heldValues: the names of hold.capture whose value the cell kept, because the redaction masks it. Never a value.
        held: z.array(heldName).max(PROBE_HOLD_LIMITS.values).optional(),
        // feature browserRefusal: why a browser probe round could not play, on a result with no probe (observer, nothing else).
        browserRefusal: BrowserRefusalSchema.optional(),
        // A sandbox.op's result, as the guest agent gave it (executor vm, nothing else).
        sandbox: SandboxResultSchema.optional(),
        // claim.snapshot's: the snapshot the cell made (executor vm, nothing else).
        snapshot: z.strictObject({ id: SnapshotIdSchema, purpose: z.enum(SNAPSHOT_PURPOSES), ms }).optional(),
        // claim.exercised's: line counts per changed file (executor vm, nothing else).
        exercised: ExercisedResultSchema.optional(),
        // claim.source's: what the checkout holds (executor vm, nothing else).
        source: ClaimSourceResultSchema.optional(),
        // How many values the cell replaced with [redacted:<rule>] in this
        // result before it left the cell (S-51).
        redactions: z.number().int().min(0).optional(),
        // How long the step ran on the cell, in ms (set for machine.reset:
        // down, up, migrate, seed and ready of the reset).
        durationMs: ms.optional(),
    }).superRefine((b, ctx) => {
        if (b.sandbox && (b.exec || b.probe || b.browserExploration || b.executor !== 'vm')) ctx.addIssue({ code: 'custom', message: 'a sandbox result is an exclusive vm result', path: ['sandbox'] });
        if (b.snapshot && (b.exec || b.probe || b.browserExploration || b.sandbox || b.executor !== 'vm')) ctx.addIssue({ code: 'custom', message: 'a snapshot result is an exclusive vm result', path: ['snapshot'] });
        if (b.exercised && (b.exec || b.probe || b.browserExploration || b.sandbox || b.snapshot || b.executor !== 'vm')) ctx.addIssue({ code: 'custom', message: 'an exercised result is an exclusive vm result', path: ['exercised'] });
        if (b.source && (b.exec || b.probe || b.browserExploration || b.sandbox || b.snapshot || b.exercised || b.session || b.browserRefusal || b.executor !== 'vm')) ctx.addIssue({ code: 'custom', message: 'a source result is an exclusive vm result', path: ['source'] });
        if (b.browserExploration && (b.exec || b.probe || b.executor !== 'observer')) ctx.addIssue({ code: 'custom', message: 'browser exploration is an exclusive observer result', path: ['browserExploration'] });
        if (b.session && (b.exec || b.probe || b.browserExploration || b.sandbox || b.snapshot || b.exercised || b.executor !== 'observer')) ctx.addIssue({ code: 'custom', message: 'a session result is an exclusive observer result', path: ['session'] });
        if (b.browserRefusal && (b.exec || b.probe || b.browserExploration || b.sandbox || b.snapshot || b.exercised || b.executor !== 'observer')) ctx.addIssue({ code: 'custom', message: 'a browser refusal is an exclusive observer result', path: ['browserRefusal'] });
        // A probe result comes from the observer, an exec result from the VM,
        // never both: a result that says otherwise is refused, not guessed.
        if (b.held && !b.probe) ctx.addIssue({ code: 'custom', message: 'held values come with a probe result', path: ['held'] });
        if (b.probe && b.exec) ctx.addIssue({ code: 'custom', message: 'a step result carries a probe or an exec result, not both', path: ['exec'] });
        if (b.probe && b.executor !== 'observer') ctx.addIssue({ code: 'custom', message: 'a probe result comes from the observer', path: ['executor'] });
        if (b.exec && b.executor !== 'vm') ctx.addIssue({ code: 'custom', message: 'an exec result comes from the VM', path: ['executor'] });
    }),
    'step.stream': z.strictObject({ stepId: z.uuid(), chunk: z.string().max(STEP_STREAM_CHUNK_MAX) }),
    // Only for a commit the worker checked is the default branch head (S-52);
    // never tied to a PR claim (the hub refuses, the cell nacks).
    'image.bake': z.strictObject({
        environmentId: id,
        orgId: id,
        recipeSha: z.string().min(1).max(128),
        sha: CommitShaSchema,
        // A multi-repository environment's bake key (contracts/workspace.ts
        // refsDigest): every repository's commit and the recipe. Absent for
        // an environment of one repository, whose key is sha and recipeSha.
        refsDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
    }),
    // Cell to hub, unsolicited (feature bakeShare, only to a hub that accepts
    // it): what a bake pushed to the org's registry, after the bake. The key
    // is the image.bake's own (orgId, environmentId, sha or refsDigest,
    // recipeSha); the hub records it only for a bake it asked of this cell.
    'image.shared': z.strictObject({
        orgId: id,
        environmentId: id,
        recipeSha: z.string().min(1).max(128),
        sha: CommitShaSchema,
        refsDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
        images: z.array(SharedImageSchema).min(1).max(MAX_SHARED_IMAGES),
    }),
    // Cell to hub, unsolicited (feature bakeOutcome, only to a hub that accepts it): a bake the cell accepted (image.bake
    // acked) ended without an image. The key is the image.bake's own; `reason` is a short word (BAKE_FAILURE_REASONS).
    // The hub logs it and the cell then refuses cell.seal with bake_failed_<reason>, so a template is never saved on it.
    // `detail` (feature bakeFailureDetail) is the bake's error text, redacted and clipped by the cell.
    'image.bake_failed': z.strictObject({
        orgId: id,
        environmentId: id,
        recipeSha: z.string().min(1).max(128),
        sha: CommitShaSchema,
        refsDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/).optional(),
        reason: z.enum(BAKE_FAILURE_REASONS),
        detail: z.string().min(1).max(MAX_BAKE_FAILURE_DETAIL).optional(),
    }),
    // Cell to hub, on the claim that built the PR side (feature imageStore, only to a hub that accepts it): the images it
    // pushed to the PR's repository by fingerprint and digest, with what the push cost, or `failed` with a short code.
    // The hub records the digest for the suite's shards, which pull it by digest. Never a name, a path or a layer.
    'image.pushed': z.strictObject({
        status: z.enum(['ok', 'failed']),
        images: z.array(z.strictObject({ fingerprint: z.string().regex(/^[0-9a-f]{64}$/), digest: z.string().regex(/^sha256:[0-9a-f]{64}$/), bytes: z.number().int().min(0), pushMs: z.number().int().min(0) })).max(MAX_SHARED_IMAGES),
        reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/).optional(),
    }),
    // Cell to hub, on a layerBuild claim (feature toolLayers): the layer the
    // cell stored (its digest and size), or why it did not. Never content, and
    // the reason is a short code. The hub releases the builder claim after it.
    'toollayer.built': z.strictObject({
        key: ToolLayerKeySchema,
        id: ToolLayerIdSchema,
        digest: ToolLayerKeySchema,
        bytes: z.number().int().min(0),
        // Packages the builder found without a registry signature (U5), recorded and allowed.
        unsigned: z.number().int().min(0).optional(),
    }),
    'toollayer.failed': z.strictObject({
        key: ToolLayerKeySchema,
        id: ToolLayerIdSchema,
        reason: z.string().regex(/^[a-z][a-z0-9_]{0,63}$/),
    }),
    // Hub to cell (feature toolLayers, the cell-held data of an org: the tool
    // layers today, a preview's kept state later): remove everything the cell
    // keeps at rest for the org. The cell acks the request at once and sends
    // org.purged when the data is gone; it refuses while a claim of the org is
    // live on it. Idempotent: a second one finds nothing and is answered the
    // same way.
    'org.purge': z.strictObject({ orgId: id }),
    // Cell to hub: the org's data at rest on this cell is gone (docs/runtime/persistent-state.md D13).
    // purged names the kinds of data the cell removed, so the hub's ack
    // tracking and a log line say what went; today only the tool layers.
    'org.purged': z.strictObject({ orgId: id, purged: z.array(z.enum(ORG_PURGE_DATA_KINDS)).max(8) }),
    // The org's sessions to remove at once (their PR closed or merged); a
    // template or a round is not one, and the cell refuses those.
    'snapshot.forget': z.strictObject({
        orgId: id,
        snapshotIds: z.array(SnapshotIdSchema).min(1).max(64),
    }),
    'pool.target': z.strictObject({
        orgId: id,
        environmentId: id,
        imageId: id,
        size: z.number().int().min(0).max(100),
        // The environment's machine size (claim.acquire size): the pool's
        // machines are made at it, so a claim of that size adopts one. A new
        // size drains the machines of the old one. Absent: the cell's default.
        machineSize: MachineSizeSchema.optional(),
    }),
    // A reply (re) to a request the hub sent, or, unsolicited (claimId, no re),
    // a security_violation the cell saw on one of its claims.
    'blocked': z
        .strictObject({
            kind: BlockerKindSchema,
            signature: z.string().min(1).max(256),
            evidenceRef: z.string().max(1_024).optional(),
            message: z.string().max(BLOCKED_MESSAGE_MAX),
        })
        .refine((b) => b.kind !== 'security_violation' || SECURITY_VIOLATION_SIGNATURE.test(b.signature), {
            message: 'a security_violation signature is the alert kind (lower snake case, at most 64 characters)',
            path: ['signature'],
        }),
    'egress.blocked': z.strictObject({
        host: z.string().max(256),
        sni: z.string().max(256).optional(),
        port: z.number().int().min(1).max(65_535),
        phase: z.enum(['build', 'test']),
        at: z.iso.datetime(),
    }),
    // Where a claim's preparation is (unsolicited, claimId, best effort: a
    // lost one fails nothing): a phase that started or ended and, while a
    // build or compose runs, the last lines of its output, redacted by the
    // cell. The worker shows it on the setup, so a long boot is never silent.
    'claim.progress': z.strictObject({
        phase: z.string().regex(/^[a-z][a-z_]{0,31}$/),
        state: z.enum(['started', 'done']),
        at: z.iso.datetime(),
        ms: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
        lines: z.array(z.string().max(LOG_LINE_MAX)).max(40).optional(),
        // Where the boot spent its time so far (the build's phases, the one
        // running marked so); only to a hub whose hello ack accepts
        // bootPhases. A boot the hub stops at its ceiling sends no
        // claim.failed: this is what says where it was.
        phases: BootPhasesSchema.optional(),
    }),
    // What a claim's memory came to (feature claimMemoryPeak, unsolicited, claimId, sent once its teardown read it): the
    // kernel's peak of the claim's whole budget (memory.peak: build, boot and Run), the largest working set seen while it
    // was ready (sampled by the cell's reads, file cache left out), and the kernel's OOM kills in the budget. In MB,
    // bounded like heartbeat memory. A cell without claim budgets sends none.
    'claim.memory': z.strictObject({
        peakMb: memoryMb,
        readyPeakMb: memoryMb.optional(),
        oomKills: z.number().int().min(0).max(1_000_000),
    }),
    // The claim's full allowlist, replacing the previous one (an approved
    // egress request reaches live claims without a new claim).
    'egress.policy': z.strictObject({
        allow: z.array(hostname).max(256),
        // Feature egressTiers: the hosts of allow approved as inspected.
        inspect: EgressInspectListSchema.optional(),
        issuedAt: z.iso.datetime(),
        // Seals a sandbox claim's egress for good (the product asks it once the
        // checkout is prepared): from then on its signed policy allows nothing,
        // whatever any later egress.policy or the cell's own lists say. Only on a
        // sandbox claim, with an empty allow and no inspect; acked after the
        // enforcers hold the sealed policy. An older cell refuses the field
        // (strict body), so a seal never silently does nothing.
        sealed: z.literal(true).optional(),
    }).refine((b) => !b.sealed || (b.allow.length === 0 && !b.inspect?.length), {
        message: 'a sealed egress policy allows nothing: allow and inspect are empty',
        path: ['sealed'],
    }),
    // Dial the preview edge (feature preview): one more outbound WebSocket,
    // with the cell's own client certificate and this one-time ticket, that
    // carries HTTP/2 with the cell as the server. Sent before the cell's
    // first route and whenever the edge has no tunnel of this cell.
    'preview.tunnel': z.strictObject({
        url: z.string().max(512).regex(PREVIEW_TUNNEL_URL_PATTERN),
        ticket: z.string().regex(PREVIEW_TUNNEL_TICKET_PATTERN),
        expiresAt: z.iso.datetime(),
    }),
    // Serve tunnel streams of this preview id to this claim's http expose
    // entry, through its observer, until `until` (the claim's lease) or an
    // unroute. A target outside the claim's expose, or not http, is nacked.
    'preview.route': z.strictObject({
        previewId: PreviewIdSchema,
        target: z.strictObject({ service: z.string().min(1).max(128), port: z.number().int().min(1).max(65_535) }),
        until: z.iso.datetime(),
    }),
    // Refuse the preview id from now on and close its open streams.
    'preview.unroute': z.strictObject({ previewId: PreviewIdSchema }),
    'cell.revoked': z.strictObject({ reason: z.string().max(512) }),
    // Seal this host before it is saved as an environment template's image (docs/runtime/host-providers.md §8.2):
    // the cell, on a fleet host with no claim live, acks and starts the host's seal unit (cell-host.sh seal), which
    // stops the cell and removes its identity, token file and /tmp. The hub sends it only to a cell whose bound key
    // is `template:<org>/<env>`; the cell refuses it when it is not a fleet host or a claim is live.
    'cell.seal': z.strictObject({}),
    // version is set only on the ack of hello: the version the hub chose (§1b).
    // accepts too, and only with names the cell's hello named
    // (HUB_ACCEPTED_FEATURES): the optional fields the cell may send this hub.
    // cellProtocols too, and only to a cell that named the feature: the cell
    // protocol versions this hub accepts at hello.
    'ack': z.strictObject({
        version: z.number().int().min(1).optional(),
        accepts: z.array(CellFeatureNameSchema).max(64).optional(),
        cellProtocols: z.strictObject({ min: z.number().int().min(1), max: z.number().int().min(1) }).optional(),
        // Only on the ack of cell.seal, and only to a hub that accepts bakeOutcome: how many baked images the cell holds
        // as tarballs in its state directory (the saved disk keeps that directory), and how many images its bake catalog
        // names (bakeImagesWanted). Kept 0 with wanted above 0 is a template with no image: the fleet refuses to promote it.
        bakeImagesKept: z.number().int().min(0).max(1_000).optional(),
        bakeImagesWanted: z.number().int().min(0).max(1_000).optional(),
    }),
    'nack': z.strictObject({
        code: z.string().min(1).max(64),
        message: z.string().max(1_024),
    }),
} as const;

export type MessageType = keyof typeof MessageBodySchemas;
export type RepoRef = z.infer<typeof RepoRefSchema>;
export const MESSAGE_TYPES = Object.keys(MessageBodySchemas) as MessageType[];

export type MessageBody<T extends MessageType> = z.infer<(typeof MessageBodySchemas)[T]>;
