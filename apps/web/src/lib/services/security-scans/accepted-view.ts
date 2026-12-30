import {
    isBroadKey,
    normalizeMarkKey,
    visiblePlaces,
} from "@libs/security-scan/domain/repository-checks";

/** A decision a team made not to act on something, until a review date. */
export type Mark = {
    key: string;
    reason: string;
    by?: string;
    at: string;
    until?: string;
    expired?: boolean;
    history?: number;
};

type Viewed = {
    key: string;
    title: string;
    resources: { id: string; key?: string; note?: string }[];
};

/** At most this many marks are written by one action. */
export const MAX_GROUP = 25;

/**
 * What a list of issues shows once the team's marks are applied. A place is
 * hidden only by a mark of its own key. A broad mark (a whole rule or title,
 * made before places were tracked) hides nothing and is listed to review.
 */
export function acceptedView<I extends Viewed>(all: I[], marks: Mark[]) {
    const live = marks.filter((m) => !m.expired && !isBroadKey(m.key));
    const { issues, hidden } = visiblePlaces(
        all,
        new Set(live.map((m) => m.key)),
    );
    const describe = (key: string) => {
        for (const issue of all) {
            if (normalizeMarkKey(issue.key) === normalizeMarkKey(key))
                return { label: issue.title, issue };
            const r = issue.resources.find((x) => x.key === key);
            if (r)
                return {
                    label: r.id + (r.note ? " · " + r.note : ""),
                    issue,
                };
        }
    };
    const known = (m: Mark) => !!describe(m.key);
    const accepted = live
        .filter(known)
        .map((m) => ({ mark: m, label: describe(m.key)!.label }));
    const due = marks.filter(
        (m) => m.expired && !isBroadKey(m.key) && known(m),
    );
    const needsReview = marks
        .filter((m) => isBroadKey(m.key))
        .flatMap((mark) => {
            const issue = all.find((i) => i.key === mark.key);
            if (!issue) return [];
            const taken = new Set(live.map((m) => m.key));
            const keys = issue.resources
                .map((r) => r.key)
                .filter((k): k is string => !!k && !taken.has(k));
            return [{ mark, issue, keys }];
        });
    return { issues, hidden, accepted, due, needsReview };
}
