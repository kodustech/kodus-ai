import { createHash } from 'node:crypto';

/**
 * Deterministic thread-id generator — a flow-free port of the legacy flow engine's
 * `createThreadId`. Produces a stable `TR-[prefix-]hash` id (≤ 32 chars) from
 * 1–5 identifiers, so the same PR / user / issue always maps to the same thread
 * for log/trace correlation. The agents that consume the thread now run on the
 * harness (no flow engine), so the id only needs to be stable, and one of a
 * kind: it also keys the thread's stored conversation.
 */

const MAX_LENGTH = 32;

export type ThreadIdentifiers = Record<string, string | number | undefined>;

export interface GeneratedThread {
    id: string;
    metadata: Record<string, unknown>;
}

/**
 * The id is the only key of a thread's stored conversation, so two sets of
 * identifiers must never share one: a digest wide enough that none can be
 * found, over the identifiers written so that no value reads as another key.
 */
const digestOf = (identifiers: ThreadIdentifiers): string =>
    createHash('sha256')
        .update(
            JSON.stringify(
                Object.entries(identifiers)
                    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
                    .map(([key, value]) => [key, String(value)]),
            ),
        )
        .digest('hex');

/**
 * The id a thread had before the digest: a 32-bit hash, so two threads could
 * share it. Only read, never written, so a conversation stored before the
 * digest is still found, and only within its own organization.
 */
const legacyHash = (str: string): string => {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        hash = (hash << 5) - hash + str.charCodeAt(i);
        hash = hash & hash;
    }
    return Math.abs(hash).toString(36);
};

const legacyThreadId = (
    identifiers: ThreadIdentifiers,
    validPrefix: string,
): string => {
    const hash = legacyHash(
        Object.entries(identifiers)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([key, value]) => `${key}-${value}`)
            .join('-'),
    );
    const base = validPrefix ? `TR-${validPrefix}-${hash}` : `TR-${hash}`;
    if (base.length <= MAX_LENGTH) return base;
    const prefixPart = validPrefix ? `TR-${validPrefix}-` : 'TR-';
    const available = MAX_LENGTH - prefixPart.length;
    if (available <= 0) return validPrefix ? `TR-${validPrefix}` : 'TR';
    return `${prefixPart}${hash.substring(0, available)}`;
};

const validatePrefix = (prefix?: string): string => {
    if (!prefix) {
        return '';
    }
    if (prefix.length > 3) {
        throw new Error(
            `Prefix "${prefix}" excede 3 caracteres. Máximo permitido: 3 caracteres.`,
        );
    }
    return prefix;
};

const validateIdentifiers = (identifiers: ThreadIdentifiers): void => {
    const count = Object.keys(identifiers).length;
    if (count === 0) {
        throw new Error('Pelo menos 1 identificador é obrigatório.');
    }
    if (count > 5) {
        throw new Error(
            `Máximo 5 identificadores permitidos. Fornecidos: ${count}`,
        );
    }
    for (const [key, value] of Object.entries(identifiers)) {
        if (value === null || value === undefined || value === '') {
            throw new Error(
                `Identificador "${key}" não pode ser vazio, null ou undefined.`,
            );
        }
    }
};

const generateThreadId = (
    identifiers: ThreadIdentifiers,
    prefix?: string,
): string => {
    validateIdentifiers(identifiers);
    const validPrefix = validatePrefix(prefix);
    const prefixPart = validPrefix ? `TR-${validPrefix}-` : 'TR-';

    return `${prefixPart}${digestOf(identifiers).substring(0, MAX_LENGTH - prefixPart.length)}`;
};

/**
 * Create a deterministic thread from 1–5 identifiers.
 * Format: `TR-[prefix-]hash` (≤ 32 chars). Throws if validations fail (same as
 * the legacy helper: 1–5 non-empty identifiers, prefix ≤ 3 chars).
 */
export function createThreadId(
    identifiers: ThreadIdentifiers,
    options: { prefix?: string; description?: string; type?: string } = {},
): GeneratedThread {
    const { prefix, description, type = 'thread' } = options;
    const threadId = generateThreadId(identifiers, prefix);
    return {
        id: threadId,
        metadata: {
            description: description || `Thread ${threadId}`,
            type,
            ...identifiers,
            legacyThreadId: legacyThreadId(identifiers, validatePrefix(prefix)),
        },
    };
}
