import type { RequestField } from '@libs/agents/infrastructure/services/agents/operations/operation-request';

import type { ProposedChange } from './chat-channels.types';

/** Short enough to read in one line. */
const ONE_LINE = 120;

interface Known {
    /** The workspace the conversation is about: not worth saying. */
    teamId: string;
    repositories: { id: string; name: string; full_name?: string }[];
}

/**
 * What a call carries, in words. It is what the person confirms, so nothing
 * is left out but the workspace they are already in.
 */
export function describeFields(fields: RequestField[], known: Known): string {
    const shown = fields.filter(
        ({ name, value }) => !(name === 'teamId' && value === known.teamId),
    );
    const lines = shown.flatMap((field) => linesOf(field, known));
    const line = lines.join(' · ');
    return lines.length === shown.length && line.length <= ONE_LINE
        ? line
        : lines.join('\n');
}

/** What a set of changes does, in one title. */
export function titleOf(changes: ProposedChange[]): string {
    const titles = new Set(changes.map((c) => c.title));
    if (titles.size === 1) return changes[0].title;
    return `${changes.length} changes`;
}

function linesOf({ name, value }: RequestField, known: Known): string[] {
    if (name === 'repositoryId') {
        const repository = known.repositories.find(
            (r) => String(r.id) === String(value),
        );
        if (repository) {
            return [`Repository: ${repository.full_name || repository.name}`];
        }
    }
    const label = labelOf(name);
    if (Array.isArray(value) && value.every(isScalar)) {
        return [`${label}: ${value.map(textOf).join(', ') || 'none'}`];
    }
    if (isScalar(value)) {
        const text = textOf(value);
        return text.includes('\n')
            ? [`${label}:`, ...text.split('\n').map(indent)]
            : [`${label}: ${text}`];
    }
    if (Array.isArray(value)) {
        return [
            `${label}:`,
            ...value.flatMap((item, i) =>
                linesOf({ name: String(i + 1), value: item }, known).map(
                    indent,
                ),
            ),
        ];
    }
    const inside = Object.entries(value as object);
    if (!inside.length) return [`${label}: empty`];
    return [
        `${label}:`,
        ...inside.flatMap(([key, item]) =>
            linesOf({ name: key, value: item }, known).map(indent),
        ),
    ];
}

const indent = (line: string) => `  ${line}`;

const isScalar = (value: unknown) =>
    value === null || typeof value !== 'object';

function textOf(value: unknown): string {
    if (value === null || value === undefined || value === '') return 'empty';
    if (typeof value === 'boolean') return value ? 'yes' : 'no';
    return String(value);
}

/** `prNumber` as "PR number". */
function labelOf(name: string): string {
    const words = name
        .replace(/([a-z\d])([A-Z])/g, '$1 $2')
        .split(/[\s_-]+/)
        .map((word) =>
            /^(pr|id|url|llm|cli)$/i.test(word)
                ? word.toUpperCase()
                : word.toLowerCase(),
        )
        .join(' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
}
