import { cutMark, isSecretFile, modelView, READ_MANY_MAX, repoPath, RepoPathError, type RepoReader } from '@libs/runtime/planner';
import { CLAIM_SOURCE_LIMITS, type ClaimSourceRequest, ClaimSourceRequestSchema, type ClaimSourceResult } from '@libs/runtime/protocol';

import { degrade } from '../../shared/observability/degrade';

// The repository at the base commit, read on the base machine (claim.source, feature claimSource). The machine holds the
// whole checkout, so a search covers every file and nothing is asked of the Git platform, whose quota the code review shares.
// What the machine cannot answer comes from the platform's reader, call by call.

/** One request to the base machine; undefined: it did not answer it. */
export type BaseSource = (request: ClaimSourceRequest) => Promise<ClaimSourceResult | undefined>;

/** Requests in flight: a claim admits four steps at once, and the planner's own commands need room. */
const IN_FLIGHT = 2;
/** After this many requests with no answer the machine is not asked again. */
const MAX_FAILURES = 3;

type BatchedReader = Required<Pick<RepoReader, 'paths' | 'readMany' | 'singleReads'>>;
export type MachineReader = Required<Pick<RepoReader, 'paths' | 'readMany' | 'read' | 'grep'>>;

/** The base commit as the machine holds it, with `platform` behind it. A text is as the product's reader shows it: secrets hidden, no more than was asked. */
export function machineSource(source: BaseSource, platform: BatchedReader & Pick<RepoReader, 'read'>, runId: string): MachineReader {
    let failures = 0;
    let running = 0;
    const waiting: Array<() => void> = [];
    const slot = async <T>(work: () => Promise<T>): Promise<T> => {
        if (running >= IN_FLIGHT) await new Promise<void>((resolve) => waiting.push(resolve));
        else running++;
        try {
            return await work();
        } finally {
            const next = waiting.shift();
            if (next) next();
            else running--;
        }
    };
    /** The answer, or undefined: ask the platform. A request the contract does not take is no failure of the machine. */
    const ask = async (request: ClaimSourceRequest, whole: (r: ClaimSourceResult) => boolean): Promise<ClaimSourceResult | undefined> => {
        if (!ClaimSourceRequestSchema.safeParse(request).success) return undefined;
        return slot(async () => {
            if (failures >= MAX_FAILURES) return undefined;
            const got = await source(request);
            if (got && whole(got)) return got;
            failures++;
            degrade('planner_machine_source', new Error(`the base machine did not answer ${request.op}`), { runId });
            return undefined;
        });
    };
    let tree: Promise<string[] | undefined> | undefined;
    let partial = false;
    const listed = (): Promise<string[] | undefined> => {
        tree ??= (async () => {
            const all: string[] = [];
            for (let offset: number | undefined = 0; offset !== undefined; ) {
                const at: number = offset;
                const page: ClaimSourceResult | undefined = await ask({ op: 'tree', offset: at }, (r) => (!!r.paths || r.truncated === true) && (r.next === undefined || r.next > at));
                if (!page) return undefined;
                if (page.truncated) {
                    // A file it does not name would read as absent: the platform lists instead, and the machine is not walked again.
                    partial = true;
                    degrade('planner_machine_source', new Error('the base machine could not list every file'), { runId });
                    return undefined;
                }
                all.push(...(page.paths ?? []));
                offset = page.next;
            }
            // A checkout with no file is one the machine no longer has.
            return all.length ? all : undefined;
        })();
        const asked = tree;
        const forget = () => {
            if (tree === asked) tree = undefined;
        };
        asked.then((all) => all ?? (partial || forget()), forget);
        return asked;
    };
    const readMany: MachineReader['readMany'] = async (paths, maxBytes) => {
        if (paths.length > READ_MANY_MAX) throw new RangeError(`readMany takes at most ${READ_MANY_MAX} paths`);
        const got = new Map<string, string | null>();
        const asked = new Map<string, string>();
        for (const path of paths) {
            const name = readable(path);
            if (name) asked.set(path, name);
            else got.set(path, null);
        }
        const texts = new Map<string, string | null>();
        // There and not read by the machine: the platform says what it holds.
        const unreadable = new Set<string>();
        const limit = Math.min(maxBytes, CLAIM_SOURCE_LIMITS.readBytes);
        // An answer carries what fits; the rest is asked for again, and each answer settles at least one path.
        for (let left = [...new Set(asked.values())]; left.length; ) {
            const wanted = new Set(left);
            const out = await ask({ op: 'files', paths: left, maxBytes: limit }, (r) => !!r.files?.some((f) => wanted.has(f.path)));
            if (!out) break;
            for (const f of out.files!) {
                if (f.text === undefined && f.cut) unreadable.add(f.path);
                else texts.set(f.path, f.text === undefined ? null : shown(f.path, f.text, limit, f.cut));
            }
            left = left.filter((p) => !texts.has(p) && !unreadable.has(p));
        }
        const rest: string[] = [];
        for (const [path, name] of asked) {
            if (texts.has(name)) got.set(path, texts.get(name)!);
            else rest.push(path);
        }
        if (rest.length) for (const [path, text] of await platform.readMany(rest, maxBytes)) got.set(path, text);
        return got;
    };
    return {
        paths: async () => (await listed())?.slice() ?? platform.paths(),
        readMany,
        read: async (path, maxBytes) => {
            // A path the reader refuses is said so, as the platform's reader does.
            repoPath(path);
            return (await readMany([path], maxBytes)).get(path) ?? null;
        },
        grep: async (text, { path, ignoreCase }) => {
            const out = await ask({ op: 'grep', text, ...(path ? { path } : {}), ...(ignoreCase ? { ignoreCase } : {}) }, (r) => r.scanned !== undefined);
            // The cell leaves an empty list out of its answer: `scanned` says it searched.
            return out ? { paths: out.paths ?? [], scanned: out.scanned!, truncated: out.truncated === true } : null;
        },
    };
}

/** The text as the product's reader shows it. The machine cuts before it answers, so the mark that says so is put here. */
function shown(path: string, text: string, limit: number, cut?: boolean): string {
    const view = modelView(path, text, limit);
    return cut && !isSecretFile(path) ? `${view}\n${cutMark(Buffer.byteLength(text))}` : view;
}

/** The path as the repository names it; undefined for one no reader takes. */
function readable(path: string): string | undefined {
    try {
        return repoPath(path) || undefined;
    } catch (e) {
        if (e instanceof RepoPathError) return undefined;
        throw e;
    }
}
