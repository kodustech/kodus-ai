import { expired, reviewBy } from './accepted-risk';

const now = new Date('2026-12-18T12:00:00Z');

it('takes a real day within the next year as the end of that day', () => {
    expect(reviewBy('2027-03-31', now)?.toISOString()).toBe(
        '2027-03-31T23:59:59.999Z',
    );
    expect(reviewBy('2026-12-18', now)?.toISOString()).toBe(
        '2026-12-18T23:59:59.999Z',
    );
});

it('refuses a past day, a day over a year away, and days that do not exist', () => {
    expect(reviewBy('2026-12-17', now)).toBeUndefined();
    expect(reviewBy('2028-01-01', now)).toBeUndefined();
    expect(reviewBy('2027-02-30', now)).toBeUndefined();
    expect(reviewBy('31/03/2027', now)).toBeUndefined();
});

it('is due once the day has passed, and never without a day', () => {
    expect(expired('2026-12-17T23:59:59.999Z', now)).toBe(true);
    expect(expired('2026-12-18T23:59:59.999Z', now)).toBe(false);
    expect(expired(undefined, now)).toBe(false);
});
