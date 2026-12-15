/** A whole number from the environment, within [min, max]; `fallback` otherwise. */
export function boundedEnvInt(
    name: string,
    fallback: number,
    min: number,
    max: number,
): number {
    const value = Number(process.env[name]);
    return Number.isInteger(value) && value >= min && value <= max
        ? value
        : fallback;
}

/**
 * The most areas one plan holds. It bounds the stored plan, not the scan's
 * length: a plan runs across as many slices as it needs.
 */
export const SCAN_MAX_UNITS = 2000;
