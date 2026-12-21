/**
 * Who owns each new finding, and the line their notice carries: what can
 * happen, how sure Kodus is, and the next step, in closed words. A finding
 * with no independent check is told only as its open question. Pure.
 */
import { findingReadiness, findingPlaceText } from './fix-queue';

export type OwnedFinding = {
    uuid: string;
    filePath: string;
    vulnerabilityClass?: string;
    startLine?: number;
    owner?: {
        username: string;
        email?: string;
        origin?: 'pr_author' | 'codeowners' | 'last_author';
    };
    evidence?: {
        verified?: boolean;
        reproduction?: { executed?: boolean; reproduced?: boolean };
        assumption?: string;
    };
};

/** What can happen, per class, for a reader who is not a security specialist. */
export const IMPACT_TEXT: Record<string, string> = {
    authz: 'someone may read or change data, or run actions, they should not',
    injection: 'input may run as code or as part of a query',
    ssrf: 'the server may be made to call addresses it should not reach',
    data_exposure: 'private data may reach someone who should not see it',
    secret_identity: 'a credential or an identity may be used by someone else',
    misconfiguration: 'a setting may leave a way in open',
    resource_exhaustion: 'requests may use up memory, time or money',
    llm: 'the AI feature may be steered into doing something it should not',
};

/** One finding's line for its owner. */
export function ownerLine(f: OwnedFinding): string {
    const readiness = findingReadiness(f.evidence, f);
    if (readiness.tier === 'blocked')
        return `${readiness.question} Next step: open it in Kodus and confirm or dismiss it.`;
    const impact =
        IMPACT_TEXT[f.vulnerabilityClass ?? ''] ?? 'a security weakness';
    const where = findingPlaceText(f);
    return readiness.tier === 'proven'
        ? `At ${where}, ${impact}. How sure: proven. Next step: open it in Kodus and apply its fix.`
        : `At ${where}, ${impact}. How sure: holds if this is true: ${readiness.assumption} Next step: check that first, then fix it.`;
}

/** The name an owner is shown with. */
export const ownerName = (owner: NonNullable<OwnedFinding['owner']>) =>
    owner.username || owner.email || '';

export type OwnerGroup = {
    /** The address the notice goes to: only a member with it reads it. */
    email: string;
    name: string;
    findings: OwnedFinding[];
    tiers: { proven: number; assumes: number; questions: number };
};

/**
 * The new findings by owner. An owner with an address gets a notice of
 * their own (the dispatcher keeps only a member who reads the repository);
 * one without (a CODEOWNERS handle or team) is only named, with a count, in
 * the scan's notice. `unowned` counts findings with no owner at all.
 */
export function groupByOwner(findings: readonly OwnedFinding[]): {
    groups: OwnerGroup[];
    owners: { name: string; count: number }[];
    unreachable: number;
    unowned: number;
} {
    const groups = new Map<string, OwnerGroup>();
    const counts = new Map<string, number>();
    let unreachable = 0;
    let unowned = 0;
    for (const f of findings) {
        const name = f.owner ? ownerName(f.owner) : '';
        if (!name) {
            unowned++;
            continue;
        }
        counts.set(name, (counts.get(name) ?? 0) + 1);
        const email = f.owner?.email?.trim().toLowerCase();
        if (!email || !email.includes('@')) {
            unreachable++;
            continue;
        }
        const group = groups.get(email) ?? {
            email,
            name,
            findings: [],
            tiers: { proven: 0, assumes: 0, questions: 0 },
        };
        group.findings.push(f);
        const tier = findingReadiness(f.evidence, f).tier;
        if (tier === 'proven') group.tiers.proven++;
        else if (tier === 'assumes') group.tiers.assumes++;
        else group.tiers.questions++;
        groups.set(email, group);
    }
    // Proven first inside a notice: the ones to act on now.
    const rank = (f: OwnedFinding) =>
        ['proven', 'assumes', 'blocked'].indexOf(
            findingReadiness(f.evidence, f).tier,
        );
    for (const g of groups.values())
        g.findings.sort((a, b) => rank(a) - rank(b));
    return {
        groups: [...groups.values()],
        owners: [...counts.entries()]
            .map(([name, count]) => ({ name, count }))
            .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name)),
        unreachable,
        unowned,
    };
}
