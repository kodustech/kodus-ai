import { STSClient, AssumeRoleCommand } from '@aws-sdk/client-sts';
import { S3Client, GetBucketVersioningCommand } from '@aws-sdk/client-s3';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import {
    compareBuckets,
    inventory,
    type ApplicationReport,
    type Catalog,
    type Source,
} from '../domain/application-report';
import type { ContractRepository } from '../domain/rabbit-contract';
import { checkProfile } from '../domain/cloud-profile';
import type { SecurityScanRecord } from '../domain/security-scan.types';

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
function priority(path: string) {
    if (/^(package-lock\.json|pnpm-lock\.yaml)$/.test(path)) return 0;
    if (/(^|\/)(package-lock\.json|pnpm-lock\.yaml)$/.test(path)) return 1;
    if (path.endsWith('.tf')) return 2;
    if (/(^|\/)(Dockerfile(\..*)?|Chart\.yaml)$/.test(path)) return 3;
    if (/(^|\/)(k8s|kubernetes|manifests|deploy|helm)\//i.test(path)) return 4;
    return path.startsWith('.github/') ? 6 : 5;
}

export async function readContext(
    sandbox: SandboxInstance,
    repo: Omit<ContractRepository, 'revision'>,
    signal?: AbortSignal,
    analyses?: SecurityScanRecord['analyses'],
): Promise<Source> {
    const deadline = AbortSignal.timeout(45000);
    const readSignal = signal ? AbortSignal.any([deadline, signal]) : deadline;
    const files = new Map<string, string>();
    let terraformIncomplete = false;
    let revision = '',
        partial = false;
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
        terraformIncomplete = partial;
        let remaining = 4000000;
        const candidates: {
            hash: string;
            size: number;
            path: string;
            rank: number;
        }[] = [];
        for (const line of entries) {
            const match =
                /^100\d{3} blob ([a-f0-9]{40,64})\s+(\d+)\t(.+)$/.exec(line);
            if (!match) {
                if (line.endsWith('.tf')) terraformIncomplete = true;
                partial = true;
                continue;
            }
            const [, hash, size, path] = match;
            if (
                (!analyses || analyses.includes('supply')) &&
                /(^|\/)(yarn\.lock|bun\.lockb?|npm-shrinkwrap\.json|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|composer\.lock|Gemfile\.lock|go\.sum|packages\.lock\.json)$/.test(
                    path,
                )
            )
                partial = true;
            if (
                (!analyses || analyses.includes('infrastructure')) &&
                /(^|\/)templates\/.*\.(tpl|ya?ml)$/.test(path)
            )
                partial = true;
            if (
                !/(^|\/)(package-lock\.json|pnpm-lock\.yaml|Dockerfile(\..*)?|[^/]+\.(tf|ya?ml))$/.test(
                    path,
                )
            )
                continue;
            if (
                analyses &&
                !analyses.includes(
                    priority(path) <= 1 ? 'supply' : 'infrastructure',
                )
            )
                continue;
            candidates.push({
                hash,
                size: Number(size),
                path,
                rank: priority(path),
            });
        }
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
                partial = true;
                continue;
            }
            remaining -= size;
            selected.push(candidate);
        }
        // Only validated object IDs enter the command. Git frames each binary blob
        // with an identity and size. Never attribute a truncated blob to another path.
        for (let i = 0; i < selected.length; i += 12) {
            readSignal.throwIfAborted();
            const group = selected.slice(i, i + 12);
            const hashes = group.map((c) => c.hash).join(' ');
            const result = await sandbox.run(
                "printf '%s\\n' " +
                    hashes +
                    ' | git -C ' +
                    dir +
                    " cat-file --batch | base64 | tr -d '\\n'",
                { timeoutMs: 15000, signal: readSignal },
            );
            if (result.exitCode !== 0) throw Error();
            const data = Buffer.from(result.stdout, 'base64');
            let offset = 0;
            for (const { hash, size, path } of group) {
                const header = hash + ' blob ' + size + '\n';
                if (
                    data.toString('ascii', offset, offset + header.length) !==
                    header
                )
                    throw Error();
                offset += header.length;
                if (data[offset + size] !== 10) throw Error();
                files.set(path, data.toString('utf8', offset, offset + size));
                offset += size + 1;
            }
        }
    } catch {
        signal?.throwIfAborted();
        terraformIncomplete = true;
        partial = true;
    }
    const source = inventory({ ...repo, revision }, files, catalog());
    if (terraformIncomplete) source.terraformIncomplete = true;
    source.partial ||= partial;
    return source;
}

export async function buildReport(
    scan: SecurityScanRecord,
    sources: Source[],
    partial: boolean,
    signal?: AbortSignal,
): Promise<ApplicationReport> {
    const profile = checkProfile(
        scan.contextProfile,
        scan,
        scan.repository,
        scan.requestedBy?.userId,
    );
    const observations = new Map<string, string>();
    if (profile) {
        const { region, roleArn, externalId, buckets } = profile;
        for (const name of buckets) observations.set(name, 'unknown');
        const timeout = AbortSignal.timeout(20000);
        const abortSignal = signal
            ? AbortSignal.any([timeout, signal])
            : timeout;
        const sts = new STSClient({ region, maxAttempts: 2 });
        let s3: S3Client | undefined;
        try {
            const { Credentials: c } = await sts.send(
                new AssumeRoleCommand({
                    RoleArn: roleArn,
                    ExternalId: externalId,
                    RoleSessionName: 'deep-scan',
                    DurationSeconds: 900,
                }),
                { abortSignal },
            );
            if (!c?.AccessKeyId || !c.SecretAccessKey || !c.SessionToken)
                throw Error();
            s3 = new S3Client({
                region,
                maxAttempts: 2,
                credentials: {
                    accessKeyId: c.AccessKeyId,
                    secretAccessKey: c.SecretAccessKey,
                    sessionToken: c.SessionToken,
                },
            });
            for (const Bucket of buckets) {
                if (abortSignal.aborted) break;
                const result = await s3
                    .send(
                        new GetBucketVersioningCommand({
                            Bucket,
                            ExpectedBucketOwner: roleArn.split(':')[4],
                        }),
                        { abortSignal },
                    )
                    .catch(() => undefined);
                if (result)
                    observations.set(Bucket, result.Status ?? 'Disabled');
            }
        } catch {
            partial = true;
        } finally {
            sts.destroy();
            s3?.destroy();
        }
    }
    signal?.throwIfAborted();
    const compare = !scan.analyses || scan.analyses.includes('infrastructure');
    const buckets = compareBuckets(sources, observations);
    if (!compare)
        for (const bucket of buckets)
            if (bucket.observed !== 'unknown') bucket.status = 'observed';
    if (partial) for (const b of buckets) b.status = 'unknown';
    return {
        sources,
        buckets,
        catalog: catalog().size > 0,
        partial:
            partial ||
            sources.some((s) => s.partial) ||
            buckets.some((b) => b.status === 'unknown'),
    };
}
