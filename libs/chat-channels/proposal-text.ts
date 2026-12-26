import type { RequestField } from '@libs/agents/infrastructure/services/agents/operations/operation-request';

import { EVENT_DEFAULTS } from '@libs/notifications/domain/catalog/defaults';

import type { ProposedChange } from './chat-channels.types';

/** Short enough to read in one line. */
const ONE_LINE = 120;

export interface KnownRule {
    uuid: string;
    title: string;
}

interface Known {
    /** The workspace the conversation is about: not worth saying. */
    organizationId: string;
    teamId: string;
    repositories: { id: string; name: string; full_name?: string }[];
    rules: KnownRule[];
}

const REPOSITORY = /^repositoryIds?$/;
const EVENTS = 'events';
const RULE = /^(ruleIds?|uuid|targetRuleUuid)$/;

/** Whether some value, at any depth, is under a name like this. */
const names = (pattern: RegExp) =>
    function has(fields: RequestField[]): boolean {
        return fields.some(
            ({ name, value }) =>
                pattern.test(name) ||
                (value !== null &&
                    typeof value === 'object' &&
                    has(
                        Object.entries(value).map(([key, item]) => ({
                            name: key,
                            value: item,
                        })),
                    )),
        );
    };
export const namesRepository = names(REPOSITORY);
export const namesRule = names(RULE);

/**
 * What a call carries, in words. It is what the person confirms, so nothing
 * is left out but the workspace they are already in.
 */
export function describeFields(fields: RequestField[], known: Known): string {
    const shown = fields.filter((field) => !isOwnWorkspace(field, known));
    const lines = shown.flatMap((field) => linesOf(field, known));
    const line = lines.join(' · ');
    return lines.length === shown.length && line.length <= ONE_LINE
        ? line
        : lines.join('\n');
}

function isOwnWorkspace({ name, value }: RequestField, known: Known): boolean {
    if (name === 'teamId') return value === known.teamId;
    if (name === 'organizationId') return value === known.organizationId;
    if (name !== 'organizationAndTeamData' || !value) return false;
    return Object.entries(value).every(([key, item]) =>
        isOwnWorkspace({ name: key, value: item }, known),
    );
}

/** What a set of changes does, in one title. */
export function titleOf(changes: ProposedChange[]): string {
    const titles = new Set(changes.map((c) => c.title));
    if (titles.size === 1) return changes[0].title;
    return `${changes.length} changes`;
}

function linesOf({ name, value }: RequestField, known: Known): string[] {
    if (name === EVENTS || REPOSITORY.test(name) || RULE.test(name)) {
        const called = [value].flat().map((id) => nameOf(name, id, known));
        if (called.length && called.every(Boolean)) {
            // Beside the new title and text of the rule it rewrites.
            const what = REPOSITORY.test(name)
                ? 'Repository'
                : name === EVENTS
                  ? 'Notifications'
                  : /uuid/i.test(name)
                    ? 'Existing rule'
                    : 'Rule';
            return [`${what}: ${called.join(', ')}`];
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

/** What people call the thing with this id, when it is known. */
function nameOf(field: string, id: unknown, known: Known): string | undefined {
    if (field === EVENTS) return EVENT_DEFAULTS[String(id)]?.label;
    if (!REPOSITORY.test(field)) {
        return known.rules.find((rule) => rule.uuid === id)?.title;
    }
    const repository = known.repositories.find(
        (r) => String(r.id) === String(id),
    );
    return repository && (repository.full_name || repository.name);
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
            /^(pr|id|url|llm|cli)s?$/i.test(word)
                ? word.toUpperCase().replace(/S$/, 's')
                : word.toLowerCase(),
        )
        .join(' ');
    return words.charAt(0).toUpperCase() + words.slice(1);
}
