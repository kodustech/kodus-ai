import { isFileTooLarge } from '../../domain/file-too-large';
import type { OrgTeam, RuntimeGitPort } from '../../domain/ports';
import { type FileCommit, READ_MANY_MAX, type RepoReader, RepoPathError, repoPath } from './repo-reader';

type Target = OrgTeam & { repositoryId: string; repositoryName: string; sha: string };

/**
 * The largest file the reader asks the Git API for. The platform refuses a
 * larger one (an error, never a cut), so a file between the agent's limit and
 * this one is read whole and cut here; past it the read fails.
 */
export const GIT_READ_MAX_BYTES = 1024 * 1024;

/**
 * Reads of one readMany in flight at once. Every read is one Git API call, and
 * the import graph and the entry finder have a wall clock (IMPORT_GRAPH_LIMITS.millis):
 * a route five hops above the changed file took about 320 reads, so at 8 in flight
 * a read of 600 ms ran out of time before the finder named a route (zero candidates,
 * the planner left to guess). A Vue page of a ~30k-file monorepo took about 800
 * reads: at 16 in flight (reads of ~250 ms) the walk read 680 and stopped at the
 * cap; at 32 it named the route in time. Far below the concurrency the Git APIs
 * tolerate from one token; the number of calls is the same either way.
 */
export const GIT_READ_MANY_PARALLEL = 32;

/** Entries of one listed directory, from the paths of the whole tree. */
function entriesOf(files: readonly string[], dir: string): string[] {
    const prefix = dir ? `${dir}/` : '';
    const out = new Set<string>();
    for (const f of files) {
        if (!f.startsWith(prefix)) continue;
        const rest = f.slice(prefix.length);
        if (!rest) continue;
        const slash = rest.indexOf('/');
        out.add(slash === -1 ? rest : `${rest.slice(0, slash)}/`);
    }
    return [...out].sort();
}

/** The first `maxBytes` bytes of the text (a cut UTF-8 sequence is dropped). */
function cut(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text) <= maxBytes) return text;
    return Buffer.from(text).subarray(0, maxBytes).toString('utf8').replace(/�$/, '');
}

/**
 * The production RepoReader of Kody's recipe author: one commit of one
 * repository through the org's Git integration, read only. The tree is listed
 * once (the integration's tree API at the SHA) and each directory is cut from
 * it; files are read by readFileAtCommit at the same SHA, as the inference
 * reads them. Every path is normalized again here (S5), whatever the caller
 * already checked. A platform that cannot list or read a commit answers as
 * an error the agent sees, never as an empty repository.
 */
export class GitRepoReader implements RepoReader {
    private tree?: Promise<string[]>;
    /** Files a readMany read one Git API call each (the platform had no batch read for them). */
    private readonly single = { count: 0 };

    constructor(
        private readonly git: Pick<RuntimeGitPort, 'readFileAtCommit' | 'listFilesAtCommit'> & Partial<Pick<RuntimeGitPort, 'readFilesAtCommit' | 'listFileCommits'>>,
        private readonly target: Target,
    ) {}

    private files(): Promise<string[]> {
        this.tree ??= (async () => {
            if (!this.git.listFilesAtCommit) throw new RepoPathError('this Git platform cannot list the repository; read files by their path');
            const out = await this.git.listFilesAtCommit(this.target);
            if (out === 'unsupported_platform') throw new RepoPathError('this Git platform cannot list the repository; read files by their path');
            return out;
        })();
        // A failed listing is not kept: the next list call asks again.
        this.tree.catch(() => (this.tree = undefined));
        return this.tree;
    }

    /** Every file path at the commit, from the same listing as list(). */
    async paths(): Promise<string[]> {
        return [...(await this.files())];
    }

    async list(dir: string): Promise<string[]> {
        return entriesOf(await this.files(), repoPath(dir, { dir: true }));
    }

    /**
     * Answered from the tree listing (one API call for every check) when the
     * platform lists commits; else by a one-byte read. A failed listing
     * throws, never answers "not there".
     */
    async exists(path: string): Promise<boolean> {
        const p = repoPath(path);
        if (!p) return false;
        if (this.git.listFilesAtCommit) {
            const listed = await this.listed();
            if (listed) return listed.has(p);
        }
        return (await this.read(p, 1)) !== null;
    }

    private listing?: Promise<Set<string> | null>;

    /** The listed paths as a set; null when this platform cannot list a commit. */
    private listed(): Promise<Set<string> | null> {
        this.listing ??= this.files().then(
            (files) => new Set(files),
            (e: unknown) => {
                // This platform cannot list: kept. A failed listing is not: the next check asks again.
                if (e instanceof RepoPathError) return null;
                this.listing = undefined;
                throw e;
            },
        );
        return this.listing;
    }

    /**
     * Several files at the commit as one call of the caller (the import
     * graph's walk counts one call per batch, v-core N5). With a git port that
     * has readFilesAtCommit the whole batch is one batched Git API read (GitHub:
     * one GraphQL query per 50 files, and a per-commit cache of what was read);
     * else each file goes through readFileAtCommit, GIT_READ_MANY_PARALLEL at a
     * time. A path the reader refuses is none, and so is a file too large to
     * read: one generated file must not lose the batch. Any other failure throws.
     */
    async readMany(paths: string[], maxBytes: number): Promise<Map<string, string | null>> {
        if (paths.length > READ_MANY_MAX) throw new RangeError(`readMany takes at most ${READ_MANY_MAX} paths`);
        const out = new Map<string, string | null>();
        if (this.git.readFilesAtCommit && paths.length > 0) {
            // A path the reader refuses is none, as in read(); the rest go to the Git API as one batch.
            const readable = new Map<string, string>();
            for (const path of paths) {
                let p: string;
                try {
                    p = repoPath(path);
                } catch (e) {
                    if (!(e instanceof RepoPathError)) throw e;
                    out.set(path, null);
                    continue;
                }
                if (p) readable.set(path, p);
                else out.set(path, null);
            }
            if (readable.size > 0) {
                const got = await this.git.readFilesAtCommit({ ...this.target, paths: [...new Set(readable.values())], maxBytes: GIT_READ_MAX_BYTES, singleReads: this.single });
                if (got === 'unsupported_platform') throw new RepoPathError('this Git platform cannot read a file at a commit');
                for (const [path, p] of readable) {
                    const text = got.get(p);
                    out.set(path, text === undefined || text === null ? null : cut(text, maxBytes));
                }
            }
            return out;
        }
        this.single.count += paths.length;
        let next = 0;
        const worker = async () => {
            while (next < paths.length) {
                const path = paths[next++];
                try {
                    out.set(path, await this.read(path, maxBytes));
                } catch (e) {
                    if (!isFileTooLarge(e) && (!(e instanceof RepoPathError) || /cannot read a file at a commit/.test(e.message))) throw e;
                    out.set(path, null);
                }
            }
        };
        await Promise.all(Array.from({ length: Math.min(GIT_READ_MANY_PARALLEL, paths.length) }, worker));
        return out;
    }

    async history(path: string, limit: number): Promise<FileCommit[] | null> {
        const p = repoPath(path);
        if (!p || !this.git.listFileCommits) return null;
        const commits = await this.git.listFileCommits({ ...this.target, path: p, limit });
        if (!commits || commits === 'unsupported_platform') return null;
        return commits.slice(0, limit).map((c) => ({ sha: c.sha, ...(c.date ? { date: c.date } : {}), subject: c.message.split('\n', 1)[0].slice(0, 300) }));
    }

    singleReads(): number {
        return this.single.count;
    }

    async read(path: string, maxBytes: number): Promise<string | null> {
        const p = repoPath(path);
        if (!p) return null;
        const text = await this.git.readFileAtCommit({ ...this.target, path: p, maxBytes: Math.max(maxBytes, GIT_READ_MAX_BYTES) });
        if (text === 'unsupported_platform') throw new RepoPathError('this Git platform cannot read a file at a commit');
        return text === null ? null : cut(text, maxBytes);
    }
}
