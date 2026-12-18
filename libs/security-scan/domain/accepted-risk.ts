/** The longest a team may accept a risk before it must decide again. */
export const MAX_ACCEPT_DAYS = 366;

/**
 * The review date a team gave when accepting a risk ("2027-03-31"), as the
 * end of that day in UTC, or undefined when the date is not a real day, is
 * not in the future, or is more than a year away. A mark without a date
 * never expires (marks made before dates existed).
 */
export function reviewBy(value: string, now = new Date()): Date | undefined {
    const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
    if (!match) return undefined;
    const [, y, m, d] = match.map(Number);
    const date = new Date(Date.UTC(y, m - 1, d, 23, 59, 59, 999));
    if (date.getUTCMonth() !== m - 1 || date.getUTCDate() !== d)
        return undefined;
    const days = (date.getTime() - now.getTime()) / 86_400_000;
    return days > 0 && days <= MAX_ACCEPT_DAYS ? date : undefined;
}

/** Whether an accepted risk is due for review again: its date has passed. */
export const expired = (until: Date | string | undefined, now = new Date()) =>
    until !== undefined && new Date(until).getTime() < now.getTime();
