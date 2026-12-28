/**
 * The Bitbucket Cloud fixture was trimmed to dates and users. Each update
 * names its source commit on the API; these are put back: the head before
 * Kody's approval, then the one the push brought.
 */
export function withSourceCommits(
    activities: ReadonlyArray<Record<string, any>>,
): Array<Record<string, any>> {
    const approval = activities.find((activity) => activity.approval);
    const approvedAt = Date.parse(approval?.approval?.date ?? '');
    return activities.map((activity) =>
        activity.update
            ? {
                  update: {
                      ...activity.update,
                      source: {
                          commit: {
                              hash:
                                  Date.parse(activity.update.date) > approvedAt
                                      ? 'bbbbbbbbbbbb'
                                      : 'aaaaaaaaaaaa',
                          },
                      },
                  },
              }
            : activity,
    );
}
