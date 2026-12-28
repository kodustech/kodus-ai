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

/**
 * How many times each lens reads a unit. A second reading, told what the
 * first reported, finds more in a file with many bugs (RealVuln dev slice:
 * F3 50.0 -> 55.3) at twice the lens cost; one until that cost is decided.
 */
export const LENS_PASSES = 1;
export const MAP_LISTING_SAMPLE = 600;
export const MAP_CANDIDATE_SAMPLE = 150;

/**
 * One investigator reads an area for all its classes, instead of one agent
 * per class (investigation.ts). Off until a measured run shows it finds as
 * much. Read when a scan starts, so an eval can run both ways.
 */
export const investigatesByArea = (): boolean =>
    process.env.API_SECURITY_SCAN_INVESTIGATOR === 'true';

/**
 * The planner may ask for the rule-abuse lens (a coupon used twice, a refund
 * above what was paid). Off: on its own cases (`--set=rules`, 2026-12-28) it
 * found all four bugs and reported none of the fixed twins, but the other
 * classes reported the same four themselves. It costs one more agent per area, so
 * it stays off until a run shows a bug only it finds. Read when a scan starts,
 * so an eval can run both ways.
 */
export const huntsRuleAbuse = (): boolean =>
    process.env.API_SECURITY_SCAN_RULE_ABUSE === 'true';
