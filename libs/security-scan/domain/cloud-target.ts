/**
 * What a Cloud-only scan runs on when no repository was chosen: the team's
 * cloud accounts. It takes the place of the repository in the scan's record,
 * under a platform no Git provider has, so its history, its one running scan
 * and its schedule stay apart from every repository's. Only who manages the
 * team's cloud connections may run or see one. Pure: the web bundles it.
 */
export const CLOUD_TARGET_PLATFORM = 'cloud';
const ID_PREFIX = 'cloud-';

export const cloudTargetKey = (teamId: string) => ({
    platform: CLOUD_TARGET_PLATFORM,
    host: CLOUD_TARGET_PLATFORM,
    id: ID_PREFIX + teamId,
});

export const CLOUD_TARGET_NAME = 'Cloud accounts';

export const isCloudTarget = (repository?: { platform?: string }) =>
    repository?.platform === CLOUD_TARGET_PLATFORM;

/** Whether an id names this team's cloud target, as a schedule's URL does. */
export const isCloudTargetId = (id: string | undefined, teamId: string) =>
    !!teamId && id === ID_PREFIX + teamId;
