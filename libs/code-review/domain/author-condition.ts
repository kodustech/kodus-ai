export type TeamMembership = 'member' | 'not-member' | 'unavailable';

export type ResolveTeamMembership = (
    team: string,
    author: string,
) => Promise<TeamMembership>;

/** `unknown` when a team the author may be in could not be read, or there is no author. */
export type AuthorMatch = 'match' | 'no-match' | 'unknown';

// Invisible format characters (zero-width spaces, BOM) come from pasted text.
const normalize = (value: string) =>
    value
        .replace(/\p{Cf}/gu, '')
        .trim()
        .toLocaleLowerCase('en-US');

/**
 * Whether the PR opener is a listed login or a member of a listed team, as
 * approval policies and risk rules both decide it. A membership the provider
 * could not read is unknown, never a no.
 */
export async function matchAuthor(
    condition: { authors?: readonly string[]; teams?: readonly string[] },
    author: string | undefined,
    membership: ResolveTeamMembership,
): Promise<AuthorMatch> {
    if (!condition.authors?.length && !condition.teams?.length)
        return 'no-match';
    const login = normalize(author ?? '');
    if (!login) return 'unknown';
    if (condition.authors?.some((candidate) => normalize(candidate) === login))
        return 'match';
    let unknown = false;
    for (const team of condition.teams ?? []) {
        const result = await membership(team, login);
        if (result === 'member') return 'match';
        unknown ||= result === 'unavailable';
    }
    return unknown ? 'unknown' : 'no-match';
}

/** One provider read per team and author; a throw or no provider is unavailable. */
export function memoizeTeamMembership(
    resolve: ResolveTeamMembership | undefined,
): ResolveTeamMembership {
    const cache = new Map<string, Promise<TeamMembership>>();
    return (team, author) => {
        const key = `${normalize(team)}\0${author}`;
        if (!cache.has(key))
            cache.set(
                key,
                resolve
                    ? Promise.resolve()
                          .then(() => resolve(team, author))
                          .catch((): TeamMembership => 'unavailable')
                    : Promise.resolve('unavailable'),
            );
        return cache.get(key)!;
    };
}
