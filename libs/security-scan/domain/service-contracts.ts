import { createHash } from 'node:crypto';
import { JSON_SCHEMA, loadAll } from 'js-yaml';

export interface ContractRepository {
    id: string;
    platform: string;
    host: string;
    fullName: string;
    revision: string;
}

export interface ContractLocation {
    repository: ContractRepository;
    file: string;
    line: number;
}

type FileRef = Omit<ContractLocation, 'line'>;
type Format = 'OpenAPI' | 'AsyncAPI' | 'gRPC';
export type ServiceLink = {
    kind: Format | 'consumesApi' | 'dependsOn';
    from: FileRef;
    to: FileRef;
};
export type Declaration = {
    file: FileRef;
    role: 'provider' | 'consumer' | Format;
    key: string;
};

// Only compare explicit catalog references and identical interface documents.
// Neither a similar route nor a matching service basename establishes a call.
function reference(raw: unknown, kind: 'component' | 'api', namespace: string) {
    if (typeof raw !== 'string' || raw.length > 256) return;
    const m = /^(?:(component|api):)?(?:([a-z0-9._-]+)\/)?([a-z0-9._-]+)$/.exec(
        raw.toLowerCase(),
    );
    if (m && (!m[1] || m[1] === kind))
        return kind + ':' + (m[2] || namespace) + '/' + m[3];
}

export function declarations(file: FileRef, text: string): Declaration[] {
    const result: Declaration[] = [];
    const contract = (role: Format) =>
        result.push({
            file,
            role,
            key: createHash('sha256').update(text).digest('hex'),
        });
    if (file.file.endsWith('.proto')) {
        if (/^\s*service\s+\w+\s*\{/m.test(text)) contract('gRPC');
        return result;
    }
    const docs: unknown[] = file.file.endsWith('.json')
        ? [JSON.parse(text)]
        : loadAll(text, { schema: JSON_SCHEMA, maxAliases: 32, maxDepth: 64 });
    for (const doc of docs) {
        if (!doc || typeof doc !== 'object') continue;
        const d = doc as Record<string, unknown>;
        if (docs.length === 1 && d.info) {
            if (
                (typeof d.openapi === 'string' || d.swagger === '2.0') &&
                d.paths
            )
                contract('OpenAPI');
            if (typeof d.asyncapi === 'string' && d.channels)
                contract('AsyncAPI');
        }
        if (
            d.kind !== 'Component' ||
            typeof d.apiVersion !== 'string' ||
            !d.apiVersion.startsWith('backstage.io/')
        )
            continue;
        const meta = d.metadata as Record<string, unknown> | undefined;
        const spec = d.spec as Record<string, unknown> | undefined;
        if (!meta || !spec || typeof meta.name !== 'string') continue;
        const namespace = meta.namespace ?? 'default';
        if (
            typeof namespace !== 'string' ||
            !/^[a-z0-9._-]{1,63}$/i.test(namespace)
        )
            continue;
        const ns = namespace.toLowerCase();
        for (const [values, kind, role] of [
            [[meta.name], 'component', 'provider'],
            [spec.providesApis, 'api', 'provider'],
            [spec.consumesApis, 'api', 'consumer'],
            [spec.dependsOn, 'component', 'consumer'],
        ] as const) {
            if (!Array.isArray(values)) continue;
            for (const value of values) {
                const key = reference(value, kind, ns);
                if (key) result.push({ file, role, key });
                if (result.length > 500) throw new Error('Catalog too large');
            }
        }
    }
    return result;
}

export function serviceLinks(
    left: Declaration[],
    right: Declaration[],
    limit: number,
) {
    const links: ServiceLink[] = [];
    const index = new Map<string, Declaration[]>();
    for (const item of right) {
        const group = index.get(item.key) ?? [];
        group.push(item);
        index.set(item.key, group);
    }
    const seen = new Set<string>();
    for (const a of left) {
        for (const b of index.get(a.key) ?? []) {
            const [from, to] = b.role === 'consumer' ? [b, a] : [a, b];
            let kind: ServiceLink['kind'];
            if (from.role === 'consumer' && to.role === 'provider') {
                kind = from.key.startsWith('api:')
                    ? 'consumesApi'
                    : 'dependsOn';
            } else if (
                from.role !== 'consumer' &&
                from.role !== 'provider' &&
                from.role === to.role
            ) {
                kind = from.role;
            } else continue;
            const id = JSON.stringify([
                kind,
                from.file.file,
                to.file.file,
                from === a,
            ]);
            if (seen.has(id)) continue;
            seen.add(id);
            links.push({ kind, from: from.file, to: to.file });
            if (links.length >= limit) return links;
        }
    }
    return links;
}

/** The services a scan saw the repository and its linked ones declare to each
 * other: OpenAPI, AsyncAPI and gRPC documents, and catalog references. */
export interface ContractReport {
    partial: boolean;
    repositoriesReviewed?: number;
    serviceLinks?: ServiceLink[];
}
