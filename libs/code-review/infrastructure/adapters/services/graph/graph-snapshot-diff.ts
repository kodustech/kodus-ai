import type {
    GraphEdgeJson,
    GraphNodeJson,
} from '@libs/code-review/infrastructure/adapters/repositories/astGraph.repository';

export interface GraphSnapshot {
    nodes: GraphNodeJson[];
    edges: GraphEdgeJson[];
    /** `metadata.file_hashes` of the parse: every parsed file, symbols or not. */
    fileHashes?: Record<string, string>;
}

/**
 * The files a complete snapshot changes against the stored graph, so the
 * write replaces only their rows instead of every row of the repository.
 *
 * A file counts as changed when it is new, gone, or its content hash differs
 * from the one stored on its nodes. A file with no usable hash on either side
 * counts as changed. Files with edges but no nodes have no stored hash, so
 * they are always rewritten; one deleted from the repository keeps its edges
 * until the next full build.
 *
 * Returns null when nothing is stored, so the caller writes the whole snapshot.
 */
export function snapshotChangedFiles(
    stored: { filePath: string; fileHash: string | null }[],
    snapshot: GraphSnapshot,
): string[] | null {
    if (!stored.length) return null;

    const storedHashes = new Map<string, Set<string | null>>();
    for (const { filePath, fileHash } of stored) {
        const hashes = storedHashes.get(filePath) ?? new Set();
        hashes.add(fileHash || null);
        storedHashes.set(filePath, hashes);
    }

    const newHashes = new Map<string, string | null>();
    const note = (filePath: string, hash?: string | null) => {
        if (!filePath) return;
        const known = newHashes.get(filePath);
        if (known === undefined || (!known && hash))
            newHashes.set(filePath, hash || null);
    };
    for (const [filePath, hash] of Object.entries(snapshot.fileHashes ?? {}))
        note(filePath, hash);
    for (const node of snapshot.nodes) note(node.file_path, node.file_hash);
    for (const edge of snapshot.edges) note(edge.file_path, null);

    const changed = new Set<string>();
    for (const [filePath, hash] of newHashes) {
        const before = storedHashes.get(filePath);
        if (!hash || !before || before.size !== 1 || !before.has(hash))
            changed.add(filePath);
    }
    for (const filePath of storedHashes.keys())
        if (!newHashes.has(filePath)) changed.add(filePath);

    return [...changed].sort();
}

/** The nodes and edges of the given files. */
export function snapshotRowsFor(
    snapshot: GraphSnapshot,
    filePaths: string[],
): { nodes: GraphNodeJson[]; edges: GraphEdgeJson[] } {
    const files = new Set(filePaths);
    return {
        nodes: snapshot.nodes.filter((node) => files.has(node.file_path)),
        edges: snapshot.edges.filter((edge) => files.has(edge.file_path)),
    };
}
