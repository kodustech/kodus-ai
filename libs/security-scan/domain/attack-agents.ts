/**
 * What the ARTEX attack agents leave behind in an AWS account, as the AWS
 * Security Blog published it on 2026-12-18. Dated data: an operator can change
 * every name, so a match is evidence and no match proves nothing.
 */
export const ATTACK_AGENTS = {
    published: '2026-12-18',
    /** AWS starts its own searches here: anything older is not this activity. */
    since: new Date('2026-08-01T00:00:00Z'),
};

/** Any name that begins with the tool's name, a customer called Artex included. */
const PREFIX = /^arte?x/i;
/**
 * The shape the agents give what they create: the prefix and a run number
 * (artex-i8831-verify, artx864-durable-admin, artex_i7774_apiprobe) or one of
 * the tool's own words. The bare prefix is not enough: it is also a company
 * name, and words such as worker or audit fit anyone's roles.
 */
const SHAPE =
    /^arte?x(?:[-_]?[ir]?\d{3,}|[-_](?:probe|proof|verify|canary|spawn|pentest)(?:$|[-_\d]))/i;

export type NamedResource = { name: string; createdAt?: Date };

/**
 * The names that match, and whether the account used the prefix before the
 * campaigns: then it is most likely the team's own, and the match is weak.
 */
export function attackAgentNames(resources: readonly NamedResource[]) {
    const old = (r: NamedResource) =>
        !!r.createdAt && r.createdAt < ATTACK_AGENTS.since;
    return {
        matches: resources.filter((r) => SHAPE.test(r.name) && !old(r)),
        ownPrefix: resources.some((r) => PREFIX.test(r.name) && old(r)),
    };
}
