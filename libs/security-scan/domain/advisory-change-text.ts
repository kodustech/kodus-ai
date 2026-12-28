import type { AdvisoryChange } from './advisory-changes';
import type { AdvisorySeverity } from './advisory-details';

// The web reads this file, so its imports stay type-only: docker/Dockerfile.web
// copies the file alone.

const RATING: Record<AdvisorySeverity, string> = {
    critical: 'Critical',
    high: 'High',
    medium: 'Medium',
    low: 'Low',
    unknown: 'not rated',
};
const RANK: Record<AdvisorySeverity, number> = {
    critical: 4,
    high: 3,
    medium: 2,
    low: 1,
    unknown: 0,
};

/** The change and what to do about it, in our words and checked values only. */
export function advisoryChangeText(c: AdvisoryChange): string {
    switch (c.kind) {
        case 'severity':
            return RANK[c.to] > RANK[c.from]
                ? `Severity went up from ${RATING[c.from]} to ${RATING[c.to]}. Check whether it needs to be fixed sooner.`
                : `Severity went down from ${RATING[c.from]} to ${RATING[c.to]}. Read the advisory before you put it off.`;
        case 'fix':
            return !c.to
                ? `The advisory no longer names ${c.from} as the fix, and names no other. If you upgraded to it, check again.`
                : c.from
                  ? `The version that fixes it changed from ${c.from} to ${c.to}. Use ${c.to} or later.`
                  : `A fixed version is out: upgrade to ${c.to} or later.`;
        case 'withdrawn':
            return 'The advisory was withdrawn, so it is no longer in the list. Read why before you drop a planned upgrade.';
        case 'not_affected':
            return `The advisory no longer covers ${c.version}, so it is no longer in the list. Read it before you drop a planned upgrade.`;
        case 'unlisted':
            return `OSV.dev no longer lists it for ${c.version}, and Kodus couldn’t read why. Open the advisory to check.`;
    }
}
