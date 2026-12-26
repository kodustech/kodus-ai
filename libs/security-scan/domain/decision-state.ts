/**
 * The decision log of a subject (a repository check, a cloud issue, a code
 * finding): entries only ever added, the last one decides. These are the pure
 * rules; the store is `application/decision-log.ts`.
 */
export type DecisionAction = 'accepted' | 'renewed' | 'revoked' | 'expired';
export type DecisionCategory =
    'false-positive' | 'accepted-risk' | 'will-not-fix' | 'mitigated-elsewhere';
export const DECISION_CATEGORIES: readonly DecisionCategory[] = [
    'false-positive',
    'accepted-risk',
    'will-not-fix',
    'mitigated-elsewhere',
];
export type DecisionActor = { userId?: string; email?: string } | 'system';

export type DecisionEntry = {
    /** 1, 2, 3 per subject. 0 is a decision stored before the log existed. */
    seq: number;
    action: DecisionAction;
    category?: DecisionCategory;
    reason?: string;
    until?: Date;
    previousUntil?: Date;
    by: DecisionActor;
    at: Date;
    /** Read from the older store: nothing is written for it. */
    legacy?: true;
};

/** The decision a subject had before the log existed. */
export type LegacyDecision = {
    reason: string;
    by?: string;
    at: Date;
    until?: Date;
};

/** An older mark, read as the first entry of its subject. */
export function legacyEntry(legacy: LegacyDecision): DecisionEntry {
    return {
        seq: 0,
        action: 'accepted',
        reason: legacy.reason,
        ...(legacy.until ? { until: legacy.until } : {}),
        by: legacy.by ? { email: legacy.by } : {},
        at: legacy.at,
        legacy: true,
    };
}

/** Oldest first. A log entry newer than the older mark overrides it. */
export function mergeHistory(
    legacy: LegacyDecision | undefined,
    log: DecisionEntry[],
): DecisionEntry[] {
    const all = [...(legacy ? [legacyEntry(legacy)] : []), ...log];
    return all.sort((a, b) => a.at.getTime() - b.at.getTime() || a.seq - b.seq);
}

export type DecisionState = {
    /** No entry: nobody decided anything. */
    decided: boolean;
    /** Accepted or renewed, and its date has not passed. */
    active: boolean;
    /** Its date passed (read time), or an expired entry was written. */
    expired: boolean;
    /** The entry that decides. */
    last?: DecisionEntry;
    /** The accepted or renewed entry that gave the reason and date. */
    grant?: DecisionEntry;
};

/** The last entry decides; a date in the past reads as expired without a write. */
export function deriveState(
    history: DecisionEntry[],
    now = new Date(),
): DecisionState {
    const last = history[history.length - 1];
    if (!last) return { decided: false, active: false, expired: false };
    const grant = [...history]
        .reverse()
        .find((e) => e.action === 'accepted' || e.action === 'renewed');
    if (last.action === 'revoked')
        return { decided: true, active: false, expired: false, last, grant };
    if (last.action === 'expired')
        return { decided: true, active: false, expired: true, last, grant };
    const due =
        last.until !== undefined && last.until.getTime() < now.getTime();
    return { decided: true, active: !due, expired: due, last, grant: last };
}

/** Accepted when nothing is active, renewed when something is. */
export function nextAction(state: DecisionState): 'accepted' | 'renewed' {
    return state.active ? 'renewed' : 'accepted';
}

/** The name an entry shows: the email, else the user id, else the system. */
export function actorName(by: DecisionActor): string | undefined {
    if (by === 'system') return 'Kodus';
    return by.email ?? by.userId;
}

/** The older single-string actor of a mark. */
export const actorOf = (
    by: { userId?: string; email?: string } | string | undefined,
): DecisionActor =>
    typeof by === 'string'
        ? by
            ? { email: by.slice(0, 200) }
            : {}
        : {
              ...(by?.userId ? { userId: by.userId.slice(0, 200) } : {}),
              ...(by?.email ? { email: by.email.slice(0, 200) } : {}),
          };

/** What the lists have always shown for a decided subject, plus how many entries it has. */
export type RiskView = {
    key: string;
    reason: string;
    by?: string;
    at: string;
    until?: string;
    expired?: boolean;
    history?: number;
};

/** The listed shape of a subject: none once revoked or never decided. */
export function riskView(
    key: string,
    history: DecisionEntry[],
    now = new Date(),
): RiskView | undefined {
    const state = deriveState(history, now);
    const grant = state.grant;
    if (!state.decided || !grant || state.last?.action === 'revoked')
        return undefined;
    const by = actorName(grant.by);
    return {
        key,
        reason: grant.reason ?? '',
        ...(by ? { by } : {}),
        at: grant.at.toISOString(),
        ...(grant.until
            ? { until: grant.until.toISOString(), expired: state.expired }
            : {}),
        history: history.length,
    };
}

/** One line of a subject's history, as the screens read it. */
export type EntryView = {
    action: DecisionAction;
    by?: { userId?: string; email?: string } | 'system';
    at: string;
    category?: DecisionCategory;
    reason?: string;
    until?: string;
    previousUntil?: string;
    /** Stored before the history existed. */
    legacy?: true;
};

/** Newest first, as the item sheet lists them. */
export function historyView(history: DecisionEntry[]): EntryView[] {
    return [...history].reverse().map((e) => ({
        action: e.action,
        by: e.by,
        at: e.at.toISOString(),
        ...(e.category ? { category: e.category } : {}),
        ...(e.reason ? { reason: e.reason } : {}),
        ...(e.until ? { until: e.until.toISOString() } : {}),
        ...(e.previousUntil
            ? { previousUntil: e.previousUntil.toISOString() }
            : {}),
        ...(e.legacy ? { legacy: true as const } : {}),
    }));
}
