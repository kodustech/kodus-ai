/**
 * `suggestionControl` keys no review has applied since grouping and quantity
 * limits were dropped from the pipeline. Old configs and old CLI versions still
 * carry them, so they are accepted on input and removed before any config is
 * stored or returned.
 */
export const RETIRED_SUGGESTION_CONTROL_KEYS = [
    'groupingMode',
    'limitationType',
    'maxSuggestions',
    'severityLimits',
] as const;

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
    !!value && typeof value === 'object' && !Array.isArray(value);

/**
 * Returns `config` without the retired `suggestionControl` keys, and without
 * `suggestionControl` when nothing else is left in it (an empty object would
 * still count as an override). Never mutates the input; returns it unchanged
 * when there is nothing to remove.
 */
export function withoutRetiredSuggestionControl<T>(config: T): T {
    if (!isPlainObject(config)) {
        return config;
    }

    const suggestionControl = config.suggestionControl;
    if (
        !isPlainObject(suggestionControl) ||
        !RETIRED_SUGGESTION_CONTROL_KEYS.some((key) => key in suggestionControl)
    ) {
        return config;
    }

    const kept = { ...suggestionControl };
    for (const key of RETIRED_SUGGESTION_CONTROL_KEYS) {
        delete kept[key];
    }

    const { suggestionControl: _retired, ...rest } = config;
    return (
        Object.keys(kept).length > 0
            ? { ...rest, suggestionControl: kept }
            : rest
    ) as T;
}

/** Whether `config.suggestionControl` carries any retired key. */
export function hasRetiredSuggestionControl(config: unknown): boolean {
    const suggestionControl = isPlainObject(config)
        ? config.suggestionControl
        : undefined;
    return (
        isPlainObject(suggestionControl) &&
        RETIRED_SUGGESTION_CONTROL_KEYS.some((key) => key in suggestionControl)
    );
}
