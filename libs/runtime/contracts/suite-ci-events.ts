export const DEFAULT_SUITE_CI_EVENTS = ['opened', 'reopened', 'ready_for_review', 'synchronize'] as const;
export const SUITE_CI_EVENTS = [...DEFAULT_SUITE_CI_EVENTS, 'approved'] as const;
export type SuiteCiEvent = (typeof SUITE_CI_EVENTS)[number];

export function validSuiteCiEvents(value: unknown): value is SuiteCiEvent[] {
    return Array.isArray(value) && value.length > 0 && value.length <= SUITE_CI_EVENTS.length &&
        new Set(value).size === value.length && value.every((event) => SUITE_CI_EVENTS.includes(event));
}
