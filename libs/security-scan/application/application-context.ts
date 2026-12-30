import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import {
    compareBuckets,
    declaredStorage,
    inventory,
    type ApplicationReport,
    type Catalog,
    type Source,
} from '../domain/application-report';
import type { ContractRepository } from '../domain/service-contracts';
import {
    isDeepScanDeniedPath,
    sensitiveFileKind,
    type DataManifestRecorder,
} from '../domain/data-manifest';
import {
    CODEOWNERS_LOCATIONS,
    ownersFor,
    parseCodeowners,
    type CodeownersRule,
} from '../domain/codeowners';
import { sweepSafeguards } from './safeguard-sweep';
import {
    AGENT_SCANNER_VERSION,
    type AgentUnread,
} from '../domain/agent-inventory';
import {
    agentClassOf,
    LOCAL_ACTION,
    isAgentFile,
    type AgentClass,
} from '../domain/agent-surface';
import { resolveCloud, type CloudConnections } from './cloud-connections';
import { readStorage } from './cloud-read';
import { checkKeys } from './leaked-keys';
import { publishedAdvisories } from '../domain/npm-advisories';
import {
    declaredKinds,
    storageKinds,
    storageName,
} from '../domain/cloud-connection';
import { keepFindings } from '../domain/cloud-groups';
import { declaresPackages, manifestsWithoutLock } from '../domain/lockfiles';
import { isNonProductionPath } from '../domain/scan-units';
import type { SecurityScanRecord } from '../domain/security-scan.types';
import {
    groupBucketFindings,
    readNothing,
    untrusted,
    type AccountReport,
} from './cloud-account';
import type { AccountSummary } from '../domain/application-report';
import { modulesOf, type CloudConnection } from '../domain/cloud-connection';

// Local exact-version index. No network calls for advisory lookup.
function catalog(): Catalog {
    const result: Catalog = new Map();
    try {
        for (const [key, ids] of Object.entries(
            JSON.parse(process.env.DEEP_SCAN_NPM_ADVISORIES || '{}'),
        )) {
            if (
                !Array.isArray(ids) ||
                !ids.every(
                    (id) => typeof id === 'string' && /^[\w-]{1,64}$/.test(id),
                )
            )
                return new Map();
            result.set(key, ids.slice(0, 8));
        }
    } catch {
        return new Map();
    }
    return result;
}
// A repository can have hundreds of unrelated CI workflows before its first lockfile.
const SUPPLY_FILE =
    /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|requirements[\w.-]*\.txt|poetry\.lock|uv\.lock|Pipfile\.lock|go\.mod|Cargo\.lock|Gemfile\.lock|composer\.lock|\.nvmrc|\.node-version|\.tool-versions)$/;
const LOCKFILE =
    /(^|\/)(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|Gemfile\.lock|composer\.lock|packages\.lock\.json|gradle\.lockfile|pom\.xml|build\.gradle(\.kts)?|[^/]+\.csproj)$/;
function priority(path: string) {
    if (SUPPLY_FILE.test(path) && !path.includes('/')) return 0;
    if (SUPPLY_FILE.test(path)) return 1;
    if (path.endsWith('.tf')) return 2;
    if (
        /(^|\/)(Dockerfile(\..*)?|Chart\.yaml|(docker-)?compose(\.[\w-]+)?\.ya?ml)$/.test(
            path,
        )
    )
        return 3;
    if (/(^|\/)(k8s|kubernetes|manifests|deploy|helm)\//i.test(path)) return 4;
    return path.startsWith('.github/') ? 6 : 5;
}

/** Credential file names kept per scan and owners kept per source. */
const MAX_SENSITIVE_FILES = 100;
const MAX_OWNER_PATHS = 300;
const MAX_CODEOWNERS_BYTES = 128 * 1024;

/** The CODEOWNERS rules a source was read with, for places found later. */
const ownerRules = new WeakMap<object, CodeownersRule[]>();

/**
 * The first CODEOWNERS owner of the places the check rows name (up to 300),
 * credential file names first. Only paths a rule matches are kept.
 */
function ownersOfPaths(source: Source, rules: CodeownersRule[]) {
    const paths = new Set<string>();
    for (const file of source.sensitiveFiles ?? []) paths.add(file.path);
    for (const risk of [
        ...(source.secretRisks ?? []),
        ...(source.agentRisks ?? []),
        ...(source.containerRisks ?? []),
        ...(source.terraformRisks ?? []),
        ...(source.safeguardRisks ?? []),
    ]) {
        paths.add(risk.path);
        for (const other of (risk as { alsoIn?: string[] }).alsoIn ?? [])
            paths.add(other);
    }
    for (const r of source.resources) if (r.kind === 'image') paths.add(r.path);
    const ownerOf: Record<string, string> = { ...source.ownerOf };
    for (const path of paths) {
        if (Object.keys(ownerOf).length >= MAX_OWNER_PATHS) break;
        if (typeof path !== 'string' || path in ownerOf) continue;
        const owner = ownersFor(rules, path)[0];
        if (owner) ownerOf[path] = owner;
    }
    return ownerOf;
}

/**
 * The source with owners for places added after its read (the credential
 * sweep). `read` is the object readContext returned.
 */
export function withOwnerOf<T extends Source>(source: T, read: Source): T {
    const rules = ownerRules.get(read);
    if (!rules) return source;
    const ownerOf = ownersOfPaths(source, rules);
    return Object.keys(ownerOf).length ? { ...source, ownerOf } : source;
}

export async function readContext(
    sandbox: SandboxInstance,
    repo: Omit<ContractRepository, 'revision'>,
    signal?: AbortSignal,
    analyses?: SecurityScanRecord['analyses'],
    /** What was read here is entered in the scan's data record. */
    recorder?: DataManifestRecorder,
    /** Set for a linked repository: its name in the record. */
    repoTag?: string,
): Promise<Source> {
    const deadline = AbortSignal.timeout(45000);
    const readSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const files = new Map<string, string>();
    let terraformIncomplete = false;
    let revision = '',
        partial = false;
    // Lockfiles the read did not open (cap, size, unsupported, failed), so
    // the gap names them instead of saying only "partial".
    const lockfilesNotRead: string[] = [];
    // Manifests with no lockfile: read only to tell which declare packages.
    let withoutLock: BlobEntry[] = [];
    const declared: string[] = [];
    // What each unread file belongs to, so the packages list and the
    // container read are not blamed for each other's gaps.
    const causes: NonNullable<Source['partialCauses']> = {};
    const containersNotRead: string[] = [];
    const mark = (path: string | 'all') => {
        partial = true;
        if (path === 'all') {
            causes.packages = causes.containers = causes.terraform = true;
        } else if (path.endsWith('.tf')) causes.terraform = true;
        else if (LOCKFILE.test(path) || SUPPLY_FILE.test(path))
            causes.packages = true;
        else if (/(^|\/)Dockerfile(\.|$)|\.ya?ml$/.test(path)) {
            causes.containers = true;
            if (
                containersNotRead.length < 20 &&
                !containersNotRead.includes(path)
            )
                containersNotRead.push(path);
        } else causes.other = true;
    };
    const unread = (path: string) => {
        if (
            LOCKFILE.test(path) &&
            lockfilesNotRead.length < 20 &&
            !lockfilesNotRead.includes(path)
        )
            lockfilesNotRead.push(path);
    };
    // Agent files in scope, and whether any of them went unread: an unread
    // file must never look like a removed agent.
    const agentsInScope = !analyses || analyses.includes('infrastructure');
    let agentsUnread = false;
    const agentFound: Partial<Record<AgentClass, number>> = {};
    // Every agent file the tree lists, and why one was not read; what is in
    // `files` at the end was read, the rest is listed with its cause.
    const agentCandidates: {
        hash: string;
        size: number;
        path: string;
        rank: number;
        cls: AgentClass;
        denied?: true;
    }[] = [];
    const agentSkipped = new Map<string, AgentUnread['reason']>();
    // Credential files, by name from the tree listing only: never read.
    const sensitive: NonNullable<Source['sensitiveFiles']> = [];
    let sensitiveMore = false;
    let treeCut = false;
    let treeRead = false;
    let codeowners:
        { hash: string; size: number; path: string; rank: number } | undefined;
    try {
        const dir = shSingleQuote(sandbox.repoDir);
        const git = (args: string) =>
            sandbox.run('git -C ' + dir + ' ' + args, {
                timeoutMs: 15000,
                signal: readSignal,
            });
        revision = (await git('rev-parse HEAD')).stdout.trim();
        if (!/^[a-f0-9]{40,64}$/.test(revision)) throw Error();
        const tree = await git('ls-tree -rlz ' + revision);
        if (tree.exitCode !== 0) throw Error();
        const entries = tree.stdout.split('\0');
        partial = entries.pop() !== '';
        treeCut = partial;
        if (partial) mark('all');
        terraformIncomplete = partial;
        agentsUnread = partial;
        let remaining = 4000000;
        const candidates: {
            hash: string;
            size: number;
            path: string;
            rank: number;
        }[] = [];
        const found = agentFound;
        const listed = new Map<string, BlobEntry>();
        for (const line of entries) {
            const match =
                /^100\d{3} blob ([a-f0-9]{40,64})\s+(\d+)\t(.+)$/.exec(line);
            if (!match) {
                if (line.endsWith('.tf')) terraformIncomplete = true;
                // The line is not a readable path: name it by its tail.
                mark(line.split('\t').pop() ?? '');
                continue;
            }
            const [, hash, size, path] = match;
            listed.set(path, { hash, size: Number(size), path });
            if (agentsInScope) {
                const kind = sensitiveFileKind(path);
                if (kind) {
                    if (
                        sensitive.length < MAX_SENSITIVE_FILES &&
                        path.length <= 300
                    )
                        sensitive.push({ path, kind });
                    else sensitiveMore = true;
                }
            }
            const at = CODEOWNERS_LOCATIONS.indexOf(path);
            if (
                at >= 0 &&
                Number(size) <= MAX_CODEOWNERS_BYTES &&
                (!codeowners ||
                    at < CODEOWNERS_LOCATIONS.indexOf(codeowners.path))
            )
                codeowners = { hash, size: Number(size), path, rank: 0 };
            // Agent files have their own budgets: a repository's dozens of CI
            // workflows must not push its MCP config out of the read.
            const cls = agentsInScope ? agentClassOf(path) : undefined;
            if (cls) {
                found[cls] = (found[cls] ?? 0) + 1;
                // A credential file is not read, whatever kind it is filed as.
                if (isDeepScanDeniedPath(path)) {
                    recorder?.refuse(path, repoTag);
                    agentsUnread = true;
                    agentSkipped.set(path, 'denied');
                    agentCandidates.push({
                        hash,
                        size: Number(size),
                        path,
                        rank: 0,
                        cls,
                        denied: true,
                    });
                    continue;
                }
                agentCandidates.push({
                    hash,
                    size: Number(size),
                    path,
                    rank: 0,
                    cls,
                });
                continue;
            }
            if (
                (!analyses || analyses.includes('supply')) &&
                LOCKFILE.test(path) &&
                !SUPPLY_FILE.test(path) &&
                !isNonProductionPath(path)
            ) {
                mark(path);
                unread(path);
            }
            if (
                (!analyses || analyses.includes('infrastructure')) &&
                /(^|\/)templates\/.*\.(tpl|ya?ml)$/.test(path)
            ) {
                partial = true;
                causes.containers = true;
            }
            if (
                !SUPPLY_FILE.test(path) &&
                !/(^|\/)(Dockerfile(\..*)?|[^/]+\.(tf|ya?ml))$/.test(path)
            )
                continue;
            if (
                analyses &&
                !analyses.includes(
                    priority(path) <= 1 ? 'supply' : 'infrastructure',
                )
            )
                continue;
            if (isDeepScanDeniedPath(path)) {
                recorder?.refuse(path, repoTag);
                mark(path);
                continue;
            }
            candidates.push({
                hash,
                size: Number(size),
                path,
                rank: priority(path),
            });
        }
        if (!analyses || analyses.includes('supply'))
            withoutLock = manifestsWithoutLock([...listed.keys()])
                .slice(0, 60)
                .map((path) => listed.get(path)!);
        candidates.sort((a, b) => a.rank - b.rank);
        const selected: typeof candidates = [];
        for (const candidate of candidates) {
            const { size, path } = candidate;
            if (
                selected.length >= 60 ||
                path.length > 200 ||
                size > remaining
            ) {
                if (path.endsWith('.tf')) terraformIncomplete = true;
                mark(path);
                unread(path);
                continue;
            }
            remaining -= size;
            selected.push(candidate);
        }
        treeRead = true;
        if (codeowners) selected.push(codeowners);
        // Read order: config, skills, workflows, instructions. Inside a
        // class the shallowest path wins, so the result does not depend on
        // the order git lists the tree, and the root files are always read.
        const plan: {
            classes: AgentClass[];
            files: number;
            bytes: number;
            /** Narrows the class: local actions have a budget of their own. */
            only?: (path: string) => boolean;
        }[] = [
            {
                classes: ['mcp', 'settings', 'catalogs'],
                files: 30,
                bytes: 256 * 1024,
            },
            { classes: ['skills'], files: 60, bytes: 512 * 1024 },
            {
                classes: ['workflows'],
                files: 128,
                bytes: 1024 * 1024,
                only: (path) => !LOCAL_ACTION.test(path),
            },
            // Read to trace what a job's local steps do. A file past the cap
            // is listed as not read, and its job is never called "not needed".
            {
                classes: ['workflows'],
                files: 60,
                bytes: 512 * 1024,
                only: (path) => LOCAL_ACTION.test(path),
            },
            // Pattern matches on the text, no model: the cap is a read budget.
            { classes: ['instructions'], files: 400, bytes: 4 * 1024 * 1024 },
        ];
        const depth = (path: string) => path.split('/').length;
        for (const { classes, files: limit, bytes: budget, only } of plan) {
            let bytes = budget,
                count = limit;
            const group = agentCandidates
                .filter(
                    (c) =>
                        !c.denied &&
                        classes.includes(c.cls) &&
                        (!only || only(c.path)),
                )
                .sort(
                    (a, b) =>
                        depth(a.path) - depth(b.path) ||
                        (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
                );
            for (const candidate of group) {
                const skip: AgentUnread['reason'] | undefined =
                    candidate.size > 256 * 1024
                        ? 'size'
                        : candidate.path.length > 200
                          ? 'failed'
                          : count <= 0
                            ? 'count'
                            : candidate.size > bytes
                              ? 'bytes'
                              : undefined;
                if (skip) {
                    agentSkipped.set(candidate.path, skip);
                    continue;
                }
                bytes -= candidate.size;
                count--;
                selected.push(candidate);
            }
        }
        for (const group of blobGroups(selected)) {
            readSignal.throwIfAborted();
            try {
                const contents = await readBlobs(
                    sandbox,
                    dir,
                    group,
                    readSignal,
                );
                for (const [path, body] of contents) files.set(path, body);
                // Parsed here into facts; those facts, not the text, reach
                // the review prompts. Listed so the record never understates.
                for (const path of contents.keys())
                    recorder?.record(path, 0, 'derived', repoTag);
            } catch {
                readSignal.throwIfAborted();
                // A failed frame invalidates this batch only. Retry each file
                // independently, never attaching a partial body to its path.
                for (const file of group) {
                    readSignal.throwIfAborted();
                    try {
                        const recovered = await readBlobs(
                            sandbox,
                            dir,
                            [file],
                            readSignal,
                        );
                        files.set(file.path, recovered.get(file.path)!);
                        recorder?.record(file.path, 0, 'derived', repoTag);
                    } catch {
                        readSignal.throwIfAborted();
                        if (isAgentFile(file.path)) {
                            agentsUnread = true;
                            agentSkipped.set(file.path, 'failed');
                        } else {
                            mark(file.path);
                            unread(file.path);
                        }
                        if (file.path.endsWith('.tf'))
                            terraformIncomplete = true;
                    }
                }
            }
        }
        for (const file of withoutLock) {
            let body: string | undefined;
            // One that cannot be read counts as declaring packages.
            if (file.size <= 256 * 1024 && !isDeepScanDeniedPath(file.path))
                try {
                    const read = await readBlobs(
                        sandbox,
                        dir,
                        [file],
                        readSignal,
                    );
                    body = read.get(file.path);
                    recorder?.record(file.path, 0, 'derived', repoTag);
                } catch {
                    readSignal.throwIfAborted();
                }
            if (body === undefined || declaresPackages(file.path, body))
                declared.push(file.path);
            if (declared.length >= 20) break;
        }
    } catch {
        signal?.throwIfAborted();
        terraformIncomplete = true;
        mark('all');
        agentsUnread = true;
    }
    // Read for owners only: it is not an input of the inventory.
    const codeownersText = codeowners ? files.get(codeowners.path) : undefined;
    if (codeowners) files.delete(codeowners.path);
    const source = inventory({ ...repo, revision }, files, catalog());
    if (agentsInScope) {
        const { risks, attemptLimit, incomplete } = await sweepSafeguards(
            sandbox,
            readSignal,
        ).catch(() => {
            signal?.throwIfAborted();
            return { risks: [], attemptLimit: undefined, incomplete: true };
        });
        source.safeguardRisks = risks;
        if (attemptLimit) source.attemptLimit = true;
        if (incomplete) source.safeguardsUnread = true;
    }
    if (agentsInScope && treeRead) {
        source.sensitiveFiles = sensitive;
        if (sensitiveMore || treeCut) source.sensitiveFilesMore = true;
    }
    if (agentsInScope) {
        source.agents ??= [];
        const coverage: NonNullable<Source['agentCoverage']> = {};
        for (const [cls, n] of Object.entries(agentFound) as [
            AgentClass,
            number,
        ][])
            coverage[cls] = { found: n, read: 0 };
        for (const path of files.keys()) {
            const cls = agentClassOf(path);
            if (cls && coverage[cls]) coverage[cls]!.read++;
        }
        if (Object.keys(coverage).length) source.agentCoverage = coverage;
        source.agentsScanner = AGENT_SCANNER_VERSION;
        // The depth-then-path order the read used, so the list is the same
        // whatever order git listed the tree in.
        const depth = (path: string) => path.split('/').length;
        const lists = new Map<string, AgentUnread>();
        for (const c of [...agentCandidates].sort(
            (a, b) =>
                depth(a.path) - depth(b.path) ||
                (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
        )) {
            if (files.has(c.path)) continue;
            // A candidate neither read nor refused for a cause failed: the
            // tree read ended early.
            const reason = agentSkipped.get(c.path) ?? 'failed';
            const entry = lists.get(c.cls + reason) ?? {
                class: c.cls,
                paths: [],
                reason,
            };
            lists.set(c.cls + reason, entry);
            if (entry.paths.length < 50) entry.paths.push(c.path);
            else entry.more = (entry.more ?? 0) + 1;
        }
        if (lists.size) source.agentUnread = [...lists.values()];
        if (
            agentsUnread ||
            Object.values(coverage).some((c) => c.read < c.found)
        )
            source.agentsIncomplete = true;
    }
    if (codeownersText !== undefined) {
        const rules = parseCodeowners(codeownersText);
        ownerRules.set(source, rules);
        const ownerOf = ownersOfPaths(source, rules);
        if (Object.keys(ownerOf).length) source.ownerOf = ownerOf;
    }
    if (terraformIncomplete) source.terraformIncomplete = true;
    if (lockfilesNotRead.length) source.lockfilesNotRead = lockfilesNotRead;
    if (declared.length) source.manifestsWithoutLock = declared;
    source.partial ||= partial;
    if (Object.keys(causes).length)
        source.partialCauses = { ...source.partialCauses, ...causes };
    if (containersNotRead.length)
        source.containerUnread = [
            ...new Set([
                ...(source.containerUnread ?? []),
                ...containersNotRead,
            ]),
        ].slice(0, 20);
    return source;
}

type BlobEntry = { hash: string; size: number; path: string };
// 720 KiB expands to 960 KiB of base64, below the local process and
// sandbox stdout limits. Include Git framing in the byte count.
const MAX_FRAME_BYTES = 720 * 1024;
const headerFor = ({ hash, size }: BlobEntry) => hash + ' blob ' + size + '\n';
const frameSize = (file: BlobEntry) => headerFor(file).length + file.size + 1;

function* blobGroups(files: BlobEntry[]) {
    let batch: BlobEntry[] = [];
    let bytes = 0;
    for (const file of files) {
        const size = frameSize(file);
        if (
            batch.length &&
            (batch.length >= 12 || bytes + size > MAX_FRAME_BYTES)
        ) {
            yield batch;
            batch = [];
            bytes = 0;
        }
        batch.push(file);
        bytes += size;
    }
    if (batch.length) yield batch;
}

async function readBlobs(
    sandbox: SandboxInstance,
    dir: string,
    group: BlobEntry[],
    signal: AbortSignal,
) {
    const size = group.reduce((total, file) => total + frameSize(file), 0);
    const hashes = group.map((c) => c.hash).join(' ');
    const parts: Buffer[] = [];
    // Oversized individual files are read as bounded ranges of the same
    // immutable Git frame. Only validated object IDs enter the command.
    for (let start = 0; start < size; start += MAX_FRAME_BYTES) {
        signal.throwIfAborted();
        const length = Math.min(MAX_FRAME_BYTES, size - start);
        const range =
            size > MAX_FRAME_BYTES
                ? ' | tail -c +' + (start + 1) + ' | head -c ' + length
                : '';
        const result = await sandbox.run(
            "printf '%s\\n' " +
                hashes +
                ' | git -C ' +
                dir +
                ' cat-file --batch' +
                range +
                " | base64 | tr -d '\\n'",
            { timeoutMs: 15000, signal },
        );
        const bytes = Buffer.from(result.stdout, 'base64');
        if (result.exitCode !== 0 || bytes.length !== length)
            throw Error('Incomplete Git batch');
        parts.push(bytes);
    }
    const data = Buffer.concat(parts);
    const files = new Map<string, string>();
    let offset = 0;
    for (const file of group) {
        const header = headerFor(file);
        if (
            !data
                .subarray(offset, offset + header.length)
                .equals(Buffer.from(header))
        )
            throw Error('Unexpected Git frame');
        offset += header.length;
        if (data[offset + file.size] !== 10)
            throw Error('Incomplete Git frame');
        files.set(file.path, data.toString('utf8', offset, offset + file.size));
        offset += file.size + 1;
    }
    return files;
}

export async function buildReport(
    scan: SecurityScanRecord,
    sources: Source[],
    partial: boolean,
    signal?: AbortSignal,
    store?: CloudConnections,
    /**
     * The team agreed to send the scanned repository's pinned package names
     * to OSV, so the scan asks it.
     * 'unknown': the setting could not be read, so nothing is sent and the
     * packages are reported as not checked because the lookup failed.
     */
    osv?: boolean | 'unknown',
    /**
     * Told each cloud account's outcome the moment its read ends, so a
     * running scan shows a failed account at once. A failure here never
     * fails the scan.
     */
    onAccount?: (account: AccountSummary) => Promise<void>,
): Promise<ApplicationReport> {
    const profiles = await resolveCloud(
        scan.contextProfile,
        scan,
        scan.repository,
        scan.requestedBy?.userId,
        store,
    );
    const compare = !scan.analyses || scan.analyses.includes('infrastructure');
    // The full account read (S3 posture, Security Hub, GuardDuty, account
    // governance on AWS and Google Cloud) of each connection made in Plugins, beside the storage comparison below.
    const accounts = Promise.all(
        profiles
            .filter(
                (p) =>
                    (p.provider === 'aws' ||
                        modulesOf(p).includes('governance')) &&
                    p.id !== 'legacy' &&
                    store,
            )
            .map(async (profile) => {
                const summary = accountSummary(
                    profile,
                    await store!.readAccountForScan(scan, profile, signal),
                );
                try {
                    await onAccount?.(summary);
                } catch {
                    // The report holds the final answer.
                }
                return summary;
            }),
    );
    // Without the account read, these connections check only the buckets they
    // name or the repository declares: a scan of Cloud alone reads no
    // repository, so one with no list reads nothing, and says so.
    const unlisted: AccountSummary[] = sources.length
        ? []
        : profiles
              .filter(
                  (p) =>
                      p.provider !== 'aws' &&
                      p.id !== 'legacy' &&
                      !modulesOf(p).includes('governance') &&
                      !p.buckets.length,
              )
              .map((profile) => ({
                  connectionId: profile.id,
                  name: profile.name ?? profile.id,
                  provider: profile.provider,
                  enabled: modulesOf(profile),
                  status: 'failed',
                  cause: 'no-buckets',
                  total: 0,
                  findings: [],
              }));
    const groups = await Promise.all(
        profiles.map(async (profile) => {
            const observations = await readStorage(
                profile.buckets.length
                    ? profile
                    : {
                          ...profile,
                          buckets: declaredStorage(
                              sources,
                              declaredKinds[profile.provider],
                              storageName[profile.provider],
                          ),
                      },
                signal,
                scan.uuid,
            );
            const kind = storageKinds[profile.provider];
            const items = compareBuckets(sources, observations, kind);
            for (const item of items) {
                if (!compare && item.observed !== 'unknown')
                    item.status = 'observed';
                if (profile.id !== 'legacy')
                    Object.assign(item, {
                        provider: profile.provider,
                        environment: profile.name,
                        kind,
                    });
            }
            return items;
        }),
    );
    // AWS key IDs the sweep found, asked of the connections with Keys on;
    // the ID itself is dropped from what the report stores.
    const keyIds = sources.flatMap((s) =>
        (s.secretRisks ?? []).flatMap((r) =>
            'keyId' in r && typeof r.keyId === 'string' ? [r.keyId] : [],
        ),
    );
    const keys = keyIds.length
        ? await checkKeys(profiles, keyIds, signal, scan.uuid).catch(
              () => new Map(),
          )
        : new Map();
    sources = sources.map((source) =>
        source.secretRisks
            ? {
                  ...source,
                  secretRisks: source.secretRisks.map((risk) => {
                      const { keyId, ...kept } = risk as typeof risk & {
                          keyId?: string;
                      };
                      const key = keyId ? keys.get(keyId) : undefined;
                      return key ? { ...kept, key } : kept;
                  }),
              }
            : source,
    );
    if (osv)
        sources = await Promise.all(
            sources.map((source) =>
                source.repository.id === scan.repository.id &&
                source.repository.host === scan.repository.host &&
                source.packages.length
                    ? osv === 'unknown'
                        ? { ...source, advisoriesFailed: true as const }
                        : withOsv(source, signal)
                    : source,
            ),
        );
    const read = [...(await accounts), ...unlisted];
    // Google Cloud storage is only compared with declared or listed buckets:
    // with none, the summary says it was left out instead of nothing.
    profiles.forEach((profile, i) => {
        if (profile.provider === 'aws' || groups[i].length) return;
        const summary = read.find((a) => a.connectionId === profile.id);
        if (summary?.modules && modulesOf(profile).includes('posture'))
            summary.modules = { ...summary.modules, posture: 'off' };
    });
    signal?.throwIfAborted();
    // Interleave connections so a large environment cannot crowd others out of the AI sample.
    const buckets: ApplicationReport['buckets'] = [];
    for (let i = 0; groups.some((g) => i < g.length); i++)
        for (const g of groups) if (g[i]) buckets.push(g[i]);
    if (partial) for (const b of buckets) b.status = 'unknown';
    return {
        sources,
        buckets,
        catalog: catalog().size > 0,
        ...(read.length ? { accounts: read } : {}),
        partial:
            partial ||
            sources.some((s) => s.partial) ||
            buckets.some((b) => b.status === 'unknown') ||
            read.some((a) => a.status !== 'read'),
    };
}

/**
 * The scanned repository's packages with the advisory IDs OSV lists for
 * their exact versions. A failed lookup leaves the source as it was: not
 * checked, never clean.
 */
async function withOsv(source: Source, signal?: AbortSignal): Promise<Source> {
    try {
        const timeout = AbortSignal.timeout(30_000);
        // Actions are compared by the advisory check, not on the report.
        const snapshot = await publishedAdvisories(
            { ...source, actions: undefined },
            signal ? AbortSignal.any([signal, timeout]) : timeout,
        );
        const ids = new Map(
            snapshot.packages.map((p) => [
                (p.ecosystem ?? 'npm') + ':' + p.name + '@' + p.version,
                p.ids.slice(0, 8),
            ]),
        );
        // One the lookup could not ask about is counted as not checked.
        const left = source.packages.filter(
            (p) =>
                !ids.has(
                    (p.ecosystem ?? 'npm') + ':' + p.name + '@' + p.version,
                ),
        ).length;
        return {
            ...source,
            advisoriesChecked: true,
            ...(left && {
                uncheckedDeps: (source.uncheckedDeps ?? 0) + left,
            }),
            packages: source.packages.map((p) => ({
                ...p,
                advisories:
                    ids.get(
                        (p.ecosystem ?? 'npm') + ':' + p.name + '@' + p.version,
                    ) ?? p.advisories,
            })),
        };
    } catch {
        signal?.throwIfAborted();
        return { ...source, advisoriesFailed: true };
    }
}

/** Findings kept per connection on the scan: the rest stay in the account check. */
export const ACCOUNT_FINDINGS_LIMIT = 100;
/**
 * The summary feeds the agents: a person's address in an IAM member
 * (user:alice@…) stays in the account check the team sees, never here.
 */
export function withoutPeople(resource: string) {
    return resource.replace(/\buser:[^\s·,]+/g, 'user:(a person)');
}

/**
 * What the scan keeps of one account read: worst first and capped, with the
 * provider's recommendation as plain text but never its links or commands. A
 * read that failed, or that the cloud refused in part, says so and is never
 * clean.
 */
export function accountSummary(
    profile: CloudConnection,
    report: AccountReport | undefined,
): AccountSummary {
    const base = {
        connectionId: profile.id,
        name: profile.name ?? profile.id,
        provider: profile.provider,
        enabled: modulesOf(profile),
    };
    if (!report) return { ...base, status: 'failed', total: 0, findings: [] };
    // The read stopped on an error: nothing was read, and the category says why.
    if (report.failure)
        return {
            ...base,
            status: 'failed',
            cause: report.failure.cause,
            total: 0,
            findings: [],
        };
    // A refused sign-in read nothing: failed, never partly read.
    if (report.signIn)
        return {
            ...base,
            status: 'failed',
            signIn: report.signIn.cause ?? 'unknown',
            cause: report.signIn.cause ?? 'unknown',
            error: report.signIn.error,
            ...(report.signIn.stage && { stage: report.signIn.stage }),
            ...(report.signedWith?.detail && {
                detail: report.signedWith.detail,
            }),
            ...(report.signedWith && { signedWith: report.signedWith }),
            ...(report.region && { coverage: { region: report.region } }),
            total: 0,
            findings: [],
        };
    const posture = report.posture;
    // Buckets left unread or past the cap, or Security Hub cut short, are a partial read.
    const gaps =
        (posture?.notRead ?? 0) > 0 ||
        (posture?.leftOut ?? 0) > 0 ||
        report.threats?.incomplete === 'error' ||
        !!report.instances?.notRead.length ||
        !!report.network?.notRead.length ||
        !!report.access?.notRead.length;
    const states = Object.values(report.modules);
    const refused = states.some((m) => m === 'denied' || m === 'failed');
    const nothingRead = readNothing(report);
    const modules = Object.fromEntries(
        Object.entries(report.modules).filter(([, v]) => v),
    ) as AccountSummary['modules'];
    const coverage: AccountSummary['coverage'] = {
        ...(report.region && { region: report.region }),
        ...(posture && {
            buckets: {
                total: posture.buckets,
                read: posture.checked,
                notRead: posture.notRead ?? 0,
                leftOut: posture.leftOut ?? 0,
                truncated: posture.truncated,
                ...(posture.timedOut && { timedOut: true as const }),
                ...(posture.deniedChecks && {
                    deniedChecks: posture.deniedChecks,
                }),
                ...(posture.publicAccessBlock && {
                    publicAccessBlock: posture.publicAccessBlock,
                }),
            },
        }),
        ...(report.threats && { threats: report.threats }),
        ...(report.instances && { instances: report.instances }),
        ...(report.activity && { activity: report.activity }),
        ...(report.network && { network: report.network }),
        ...(report.access && { access: report.access }),
    };
    const { kept, severeLeftOut } = keepFindings(
        groupBucketFindings(report.findings),
        ACCOUNT_FINDINGS_LIMIT,
    );
    return {
        ...base,
        status: nothingRead ? 'failed' : refused || gaps ? 'partial' : 'read',
        ...(nothingRead && {
            cause: states.every((m) => m === 'denied' || m === 'off')
                ? ('all-modules-denied' as const)
                : ('read-error' as const),
        }),
        ...(Object.keys(modules ?? {}).length && { modules }),
        ...(Object.keys(coverage).length && { coverage }),
        total: report.findings.length,
        ...(severeLeftOut && { severeLeftOut }),
        findings: kept.map(
            ({
                severity,
                resources,
                kind,
                module,
                title,
                resource,
                source,
                detail,
                fix,
                package: pkg,
                fixedIn,
                code,
            }) => ({
                severity,
                ...(kind ? { kind } : {}),
                module,
                title,
                resource: withoutPeople(resource),
                ...(resources
                    ? { resources: resources.map(withoutPeople) }
                    : {}),
                source,
                ...(detail ? { detail: untrusted(detail) } : {}),
                ...(fix?.text ? { fixText: untrusted(fix.text) } : {}),
                ...(pkg ? { package: pkg } : {}),
                ...(fixedIn ? { fixedIn: untrusted(fixedIn) } : {}),
                ...(code ? { code } : {}),
            }),
        ),
    };
}
