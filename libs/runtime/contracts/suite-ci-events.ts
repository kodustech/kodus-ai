export const DEFAULT_SUITE_CI_EVENTS = ['opened', 'reopened', 'ready_for_review', 'synchronize'] as const;
export const SUITE_CI_EVENTS = [...DEFAULT_SUITE_CI_EVENTS, 'approved'] as const;
export type SuiteCiEvent = (typeof SUITE_CI_EVENTS)[number];

export function validSuiteCiEvents(value: unknown): value is SuiteCiEvent[] {
    return Array.isArray(value) && value.length > 0 && value.length <= SUITE_CI_EVENTS.length &&
        new Set(value).size === value.length && value.every((event) => SUITE_CI_EVENTS.includes(event));
}

export interface SuiteCiPolicy {
    merge?: boolean;
    workflow?: string;
    paths?: string[];
}

/** Exact filenames, a single wildcard within a segment, or a trailing recursive directory. */
export function validSuitePaths(value: unknown): value is string[] {
    return Array.isArray(value) && value.length > 0 && value.length <= 256 &&
        value.every((path) => typeof path === 'string' && path.length <= 512 &&
            /^[\w./-]+(?:\*\*?|\*[\w./-]+)?$/.test(path) && !path.startsWith('/') &&
            !path.includes('..') && (!path.includes('**') || path.endsWith('/**')));
}

export function validSuitePolicy(value: unknown): value is SuiteCiPolicy {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const policy = value as SuiteCiPolicy;
    return Object.keys(value).every((key) => ['merge', 'paths', 'workflow'].includes(key)) &&
        (policy.merge === undefined || typeof policy.merge === 'boolean') &&
        (policy.paths === undefined || validSuitePaths(policy.paths)) &&
        (policy.workflow === undefined || (policy.paths === undefined && typeof policy.workflow === 'string' &&
            /^\.github\/workflows\/[\w.-]{1,200}\.ya?ml$/.test(policy.workflow)));
}
