import {
    type FindingDismissalConfig,
    withoutInvisibleCharacters,
} from '@libs/core/infrastructure/config/types/general/finding-dismissal';
import type { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';

/** Someone in a review thread, as the code host names them. */
export interface ThreadPerson {
    /** Provider user id: what the members list and the settings store. */
    id?: string | number | null;
    /** The login a team membership is checked with: GitHub login, GitLab
     *  username, Azure DevOps unique name. */
    handle?: string | null;
    /** Other ids the host gives the same person: Azure names people by Graph
     *  descriptor and by identity GUID, and a list may hold either. */
    aliases?: readonly (string | number)[] | null;
}

export type TeamMembershipAnswer = 'member' | 'not-member' | 'unavailable';

/** `unavailable`: a team could not be checked; it never counts as listed. */
export type DismissalStanding = 'allowed' | 'not-allowed' | 'unavailable';

export interface FindingDismissalList {
    users: ReadonlySet<string>;
    teams: readonly string[];
}

const GUID_SHAPED = /^[0-9a-f-]+$/i;

/**
 * An id as every side of the comparison reads it: the settings, the webhook,
 * the thread reads. Bitbucket wraps uuids in braces on some of them, and
 * GUIDs come in either case; anything else keeps its case, since an Azure
 * descriptor's encoded part is case-sensitive.
 */
export function normalizePersonId(id: unknown): string | undefined {
    if (typeof id !== 'string' && typeof id !== 'number') return undefined;
    const value = withoutInvisibleCharacters(String(id)).replace(
        /^\{|\}$/g,
        '',
    );
    return (GUID_SHAPED.test(value) ? value.toLowerCase() : value) || undefined;
}

/**
 * The list resolved at repository scope (workspace, repository, the
 * repository's kodus-config.yml), whatever a directory set: the list judges
 * the threads of a whole PR.
 */
export function withRepositoryFindingDismissal<T extends object>(
    merged: T,
    repositoryLevel: {
        findingDismissal?: FindingDismissalConfig;
        findingDismissalUnreadable?: boolean;
    },
): T {
    const {
        findingDismissal: _list,
        findingDismissalUnreadable: _unreadable,
        ...rest
    } = merged as T & {
        findingDismissal?: FindingDismissalConfig;
        findingDismissalUnreadable?: boolean;
    };
    return {
        ...rest,
        ...(repositoryLevel.findingDismissal !== undefined && {
            findingDismissal: repositoryLevel.findingDismissal,
        }),
        ...(repositoryLevel.findingDismissalUnreadable && {
            findingDismissalUnreadable: true,
        }),
    } as T;
}

/**
 * The list a repository set, or undefined when it set none: then anyone may
 * dismiss a finding, as before the setting existed.
 */
export function findingDismissalListOf(
    config: { findingDismissal?: FindingDismissalConfig } | undefined,
): FindingDismissalList | undefined {
    const setting = config?.findingDismissal;
    const users = new Set(
        (Array.isArray(setting?.users) ? setting.users : [])
            .map(normalizePersonId)
            .filter((id): id is string => !!id),
    );
    const teams = (Array.isArray(setting?.teams) ? setting.teams : [])
        .filter((team): team is string => typeof team === 'string')
        .map(withoutInvisibleCharacters)
        .filter((team) => team !== '');
    return users.size || teams.length ? { users, teams } : undefined;
}

export interface DismissalJudge {
    readonly list: FindingDismissalList;
    standing(person: ThreadPerson | undefined): Promise<DismissalStanding>;
    /** Team lookups made so far, for the logs. */
    teamChecks(): number;
}

/**
 * Judges people against one list. Users match by id only: a name can be
 * chosen, an id cannot. A team counts only when the host confirms the
 * membership; a lookup that fails or cannot say leaves the person
 * `unavailable`, which no caller treats as listed. Each (team, handle) is
 * asked once.
 */
export function createDismissalJudge(
    list: FindingDismissalList,
    membership: (team: string, handle: string) => Promise<TeamMembershipAnswer>,
): DismissalJudge {
    const asked = new Map<string, Promise<TeamMembershipAnswer>>();
    const memberOf = (team: string, handle: string) => {
        const key = `${team.trim().toLowerCase()}\0${handle.trim().toLowerCase()}`;
        let answer = asked.get(key);
        if (!answer) {
            answer = membership(team, handle).catch(
                () => 'unavailable' as const,
            );
            asked.set(key, answer);
        }
        return answer;
    };

    return {
        list,
        teamChecks: () => asked.size,
        async standing(person) {
            const id = normalizePersonId(person?.id);
            const ids = [id, ...(person?.aliases ?? []).map(normalizePersonId)];
            if (ids.some((each) => each && list.users.has(each)))
                return 'allowed';
            if (!list.teams.length) return 'not-allowed';
            if (!id && !person?.handle) return 'not-allowed';
            const handle = person?.handle?.trim();
            if (!handle) return 'unavailable';
            // One team at a time, so a long list never fans out into a burst
            // of host calls, and none past the first that says member.
            let unavailable = false;
            for (const team of list.teams) {
                const answer = await memberOf(team, handle);
                if (answer === 'member') return 'allowed';
                if (answer === 'unavailable') unavailable = true;
            }
            return unavailable ? 'unavailable' : 'not-allowed';
        },
    };
}

/**
 * The judge for a repository's resolved config, or undefined when it lists
 * nobody. `membership` asks the host whether a handle is in a team.
 */
export function dismissalJudgeFor(
    config: { findingDismissal?: FindingDismissalConfig } | undefined,
    membership: (team: string, handle: string) => Promise<TeamMembershipAnswer>,
): DismissalJudge | undefined {
    const list = findingDismissalListOf(config);
    return list ? createDismissalJudge(list, membership) : undefined;
}

/** The host call a judge asks team membership through. */
export interface TeamMembershipHost {
    getApprovalTeamMembership(params: {
        organizationAndTeamData: OrganizationAndTeamData;
        repository: { id: string; name: string };
        team: string;
        author: string;
    }): Promise<TeamMembershipAnswer>;
}

/**
 * The judge for one repository, asking its host about teams. A list that
 * invalid review settings dropped (`unavailableReviewSettings`) confirms
 * nobody: it was there, and cannot be read.
 */
export function repositoryDismissalJudge(
    config:
        | {
              findingDismissal?: FindingDismissalConfig;
              findingDismissalUnreadable?: boolean;
          }
        | undefined,
    host: TeamMembershipHost,
    organizationAndTeamData: OrganizationAndTeamData,
    repository: { id: string; name: string },
): DismissalJudge | undefined {
    if (config?.findingDismissalUnreadable)
        return {
            list: { users: new Set(), teams: [] },
            teamChecks: () => 0,
            standing: async () => 'unavailable',
        };
    return dismissalJudgeFor(config, (team, handle) =>
        host.getApprovalTeamMembership({
            organizationAndTeamData,
            repository: { id: repository.id, name: repository.name },
            team,
            author: handle,
        }),
    );
}
