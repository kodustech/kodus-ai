import { adviceText, findUnconditionalOrders } from './advice-guard';
import { CLASS_TECHNICAL, classQuestion } from './class-words';
import { proofOutdated, type CodeStamp } from './proof-age';
/**
 * One list of what to fix, across what a deep scan found: confirmed code
 * findings, repository checks, dependency alerts and cloud priorities, in
 * one order. Pure and import-free: the web bundles it.
 */
import { clean } from './repository-checks';

export type QueueSeverity = 'critical' | 'high' | 'medium' | 'low';
export type QueueArea = 'code' | 'repository' | 'dependency' | 'cloud';
export type QueueItem = {
    /** Stable across scans: how "fixed since last scan" is told. */
    key: string;
    area: QueueArea;
    severity: QueueSeverity;
    title: string;
    where?: string;
    owner?: string;
    /** How sure: an independent agent confirmed it, or a deterministic check found it. */
    sure: 'confirmed' | 'checked' | 'reported';
    /**
     * Cloud items only: the ids of the account findings it covers (see
     * cloudFindingId). Absent on reports that did not record them.
     */
    members?: string[];
    /** One or two sentences on what to do, from the source that found it. */
    fix?: string;
    /** Where the evidence is: a tab of the page, and for code the finding. */
    link?: {
        view: 'findings' | 'dependencies' | 'infrastructure';
        peek?: string;
        /** The item's own key: the screen opens at that row, not only the tab. */
        item?: string;
    };
    /** The whole fix text, when `fix` is its first sentence (see the row's Show full fix). */
    fullFix?: string;
    /** What is wrong, in our words, for the copied prompt. Not for code. */
    what?: string;
    /** Paths or ids of the places (up to 200), for the copied prompt. */
    places?: string[];
    /** A sentence for the agent after the data block. */
    promptHint?: string;
    /** Dependencies only: used in real attacks, so it sorts with the critical ones. */
    exploited?: true;
    /** Code only: the finding's id, what the copy-fix prompt takes. */
    issueId?: string;
    /** Code only: what the finding needs, as a line (see findingNeeds). */
    needs?: string;
    /** Code only: distinct files the attack path touches (see findingTouches). */
    touches?: number;
    /** Code only: how ready it is to act on (see findingReadiness). */
    readiness?: FindingReadiness;
};

/** The longest precondition shown on a finding. */
export const FOOTHOLD_MAX = 200;

/** A sentence as a row shows it: cut at a word, and shown as cut. */
function brief(value?: string): string {
    const text = clean(value ?? '', 5000);
    if (text.length <= FOOTHOLD_MAX) return text;
    const cut = text.slice(0, FOOTHOLD_MAX - 1);
    return cut.slice(0, cut.lastIndexOf(' ')).replace(/[\s,;(]+$/, '') + '…';
}

/** What a finding's evidence says about what it needs. */
export type FindingNeedsEvidence = {
    foothold?: string;
    assumption?: string;
    attackPath?: { file: string; line: number; note: string }[];
};

/**
 * The precondition of a code finding, for the first line of its row: what an
 * attacker must already have (the verifier's foothold), else the deployment
 * fact it depends on, else the entry point of its attack path. Never
 * invented: nothing when the evidence holds none of them.
 */
export function findingNeeds(
    evidence?: FindingNeedsEvidence,
): string | undefined {
    if (!evidence) return undefined;
    const foothold = brief(evidence.foothold);
    if (foothold) return 'Needs: ' + foothold;
    const assumption = brief(evidence.assumption);
    if (assumption) return 'Needs: ' + assumption;
    const entry = evidence.attackPath?.[0];
    const note = entry ? brief(entry.note) : '';
    if (entry && note)
        return `Entry: ${note} (${clean(entry.file ?? '', 300)}:${entry.line})`;
    return undefined;
}

/**
 * How ready a code finding is to act on, from what the scan stored, never
 * from the model's own words:
 * - proven: the scan holds evidence it checked itself (the reproduction test
 *   ran and reproduced it, or the independent check kept it without
 *   depending on anything outside the code);
 * - assumes: the independent check kept it under one stated assumption;
 * - blocked: the evidence is missing (the check failed, or was not
 *   recorded): only the open question is shown, never the finding's text.
 * - recheck: it was proven, but a later scan saw a file the proof was made
 *   on at another version: the proof may no longer hold. Like assumes and
 *   blocked, nothing that cannot be undone is advised until it is checked.
 * Missing data never reads as proven.
 */
export type FindingTier = 'proven' | 'assumes' | 'blocked' | 'recheck';

export type FindingReadinessEvidence = FindingNeedsEvidence & {
    verified?: boolean;
    reproduction?: { executed?: boolean; reproduced?: boolean };
    /** The code the finding was checked against when it was stored. */
    provenAt?: CodeStamp;
    /** The same files as a later scan that did not check it again saw them. */
    seenAt?: CodeStamp;
};

export type FindingReadiness = {
    tier: FindingTier;
    /** assumes: the one assumption it holds under. */
    assumption?: string;
    /** blocked: the open question, the only text shown for it. */
    question?: string;
    /** recheck: why the proof may no longer hold, in plain words. */
    recheck?: string;
};

/** The place and class of a finding, for its open question. */
export type FindingPlace = {
    vulnerabilityClass?: string;
    filePath?: string;
    startLine?: number;
};

/** The technical name of each class, a detail only: see class-words. */
export const CLASS_WORDS: Record<string, string> = CLASS_TECHNICAL;

/** "src/a.ts:12", the file alone, or "this place" when nothing is known. */
export const findingPlaceText = (place: FindingPlace) =>
    place.filePath
        ? clean(place.filePath, 300) +
          (place.startLine ? ':' + place.startLine : '')
        : 'this place';

export function findingReadiness(
    evidence: FindingReadinessEvidence | undefined,
    place: FindingPlace = {},
): FindingReadiness {
    const reproduced =
        evidence?.reproduction?.executed === true &&
        evidence.reproduction.reproduced === true;
    const assumption =
        evidence?.verified === true ? brief(evidence.assumption) : '';
    if (reproduced || (evidence?.verified === true && !assumption))
        return proofOutdated(evidence?.provenAt, evidence?.seenAt)
            ? { tier: 'recheck', recheck: recheckText(place) }
            : { tier: 'proven' };
    if (assumption) return { tier: 'assumes', assumption };
    const why =
        evidence?.verified === false
            ? 'The independent check could not judge it.'
            : 'The scan holds no independent check of it.';
    return {
        tier: 'blocked',
        question: `Open question: at ${findingPlaceText(place)}, ${classQuestion(place.vulnerabilityClass)}? ${why}`,
    };
}

/** Why a proof from an older version of the code is not shown as proven. */
export const recheckText = (place: FindingPlace = {}) =>
    `This was proven on an older version of ${place.filePath ? clean(place.filePath, 300) : 'this code'}. The code has changed since, so the proof may no longer hold: check again that the problem is still there before acting on it.`;

/** What a tier badge says. */
export const TIER_LABEL: Record<FindingTier, string> = {
    proven: 'Proven',
    assumes: 'Holds if',
    blocked: 'Open question',
    recheck: 'Check again',
};

/**
 * The fix of a code finding as it may be shown: as written for a proven
 * finding, or when it orders nothing that cannot be undone. Otherwise the
 * step that is safe first: check what the finding holds under, then decide.
 */
export function findingFixText(
    fix: string,
    readiness: FindingReadiness,
    place: FindingPlace = {},
): string {
    if (readiness.tier === 'proven')
        return adviceText({
            text: fix,
            evidence: { kind: 'stored', ref: 'proven finding' },
        });
    if (!findUnconditionalOrders(fix).length) return fix;
    const at = findingPlaceText(place);
    if (readiness.tier === 'recheck')
        return `Check first: the proof is from an older version of the code at ${at}. Read the code there now and confirm the problem is still there. Leave every step that cannot be undone until it is confirmed.`;
    return readiness.tier === 'assumes' && readiness.assumption
        ? `Check first that this holds: ${readiness.assumption} Then change the code at ${at}. Leave every step that cannot be undone until it is confirmed.`
        : `Check first: read the code at ${at} and confirm the report. Leave every step that cannot be undone until it is confirmed.`;
}

/**
 * A stored deep scan description with its Fix section passed through
 * findingFixText. The section is the paragraph run after "**Fix**" up to the
 * closing CWE or "found at" line, as buildIssueDescription writes it.
 */
export function guardFindingDescription(
    description: string,
    readiness: FindingReadiness,
    place: FindingPlace = {},
): string {
    const parts = splitFindingDescription(description);
    if (parts.fix === undefined) return description;
    return (
        parts.text + findingFixText(parts.fix, readiness, place) + parts.meta
    );
}

/**
 * The parts of a stored deep scan description, as buildIssueDescription
 * writes it: everything up to the fix ("**Fix**" included), the fix, and the
 * closing CWE or "found at" line. The three joined are the description.
 */
export function splitFindingDescription(description: string): {
    text: string;
    fix?: string;
    meta: string;
} {
    const mark = '**Fix**\n';
    const at = description.indexOf(mark);
    if (at < 0) return { text: description, meta: '' };
    const text = description.slice(0, at + mark.length);
    const rest = description.slice(at + mark.length);
    const tail = /\n\n((?:CWE-\d+)?(?: · )?(?:found at [0-9a-f]+)?)$/.exec(
        rest,
    );
    const meta = tail && tail[1] ? tail[0] : '';
    return {
        text,
        fix: meta ? rest.slice(0, rest.length - meta.length) : rest,
        meta,
    };
}

/** The longest "what can happen" sentence the panel opens with. */
const IMPACT_MAX = 220;

/**
 * What can happen, in one sentence, from the "Impact:" part a scan writes in
 * a finding's description. The scan's own words, cut at the end of a clause
 * or a word; nothing when the description has no such part. Never for a
 * blocked finding: its report is not shown.
 */
export function findingImpact(
    description: string,
    readiness: FindingReadiness,
): string | undefined {
    if (readiness.tier === 'blocked') return undefined;
    const part =
        /(?:^|\s)(?:\*\*)?Impact:?(?:\*\*)?:?\s+([\s\S]+?)(?=\s(?:\*\*)?Fix\b(?:\*\*)?:?|$)/.exec(
            description,
        )?.[1];
    // "e.g." is no end of a sentence, and reads worse than the words.
    const words = (part ?? '')
        .replace(/\be\.g\.,?\s/g, 'for example ')
        .replace(/\bi\.e\.,?\s/g, 'that is ');
    const sentence = clean(firstSentence(words), 5000);
    if (!sentence) return undefined;
    let text = sentence;
    if (text.length > IMPACT_MAX) {
        const head = text.slice(0, IMPACT_MAX);
        const clause = Math.max(
            head.lastIndexOf('; '),
            head.lastIndexOf(' \u2014 '),
        );
        text =
            clause > 40
                ? text.slice(0, clause) + '.'
                : text
                      .slice(0, text.slice(0, IMPACT_MAX - 1).lastIndexOf(' '))
                      .replace(/[\s,;(]+$/, '') + '…';
    }
    return text.charAt(0).toUpperCase() + text.slice(1);
}

/**
 * When a finding the independent check refuted is worth reading again:
 * shown beside it, never used to suppress or filter anything.
 */
export function refutedReopenWhen(record: {
    vulnerabilityClass?: string;
    filePath?: string;
    startLine?: number;
}): string {
    const at = findingPlaceText(record);
    const what: Record<string, string> = {
        authz: 'a caller reaches it without the access check the second check found',
        injection:
            'input a user controls reaches it without the escaping or validation the second check found',
        ssrf: 'an address a user controls reaches the request it makes',
        data_exposure:
            'what it returns reaches a caller that should not see it',
        secret_identity: 'the value turns out to be a working credential',
        misconfiguration: 'the setting is used outside development',
        resource_exhaustion:
            'a caller can reach it without the limit the second check found',
        llm: 'outside text reaches the model or the tools it can call',
        rule_abuse:
            'a request gets past the limit or the step the second check found',
    };
    return `Reopen when the code at ${at} changes, or when new evidence shows ${what[record.vulnerabilityClass ?? ''] ?? 'the problem the second check ruled out'}.`;
}

/** Distinct files an attack path runs through; none when it names no file. */
export function findingTouches(
    evidence?: FindingNeedsEvidence,
): number | undefined {
    const files = new Set(
        (evidence?.attackPath ?? []).map((s) => s.file).filter(Boolean),
    );
    return files.size || undefined;
}

/** "Touches 3 files", singular for one. */
export const touchesText = (n: number) =>
    `Touches ${n} ${n === 1 ? 'file' : 'files'}`;

/** The first sentence of a text: a queue row stays short. */
export const firstSentence = (text: string) =>
    (text.trim().match(/^[\s\S]*?[.!?](?=\s|$)/)?.[0] ?? text).trim();

/**
 * The short fix of a check. The unpinned-actions rule keeps its Dependabot
 * sentence (the line before the ready block) beside the first one: that is
 * the part a developer acts on.
 */
function checkFix(key: string, text: string): string {
    if (!key.startsWith('agent:workflow-unpinned-action'))
        return firstSentence(text);
    const line = text.split('\n')[0].replace(/:$/, '.');
    return line;
}

const NO_FIXED_VERSION = adviceText({
    text: 'No fixed version is published. Kodus did not check whether the affected code is used. If it is, replace the package or pin another version; if not, accept the risk.',
});

/**
 * One account finding, the same on every scan whatever the ranking called
 * it. `account` is the connection's name, as the cloud ranking records it.
 */
export const cloudFindingId = (
    account: string,
    f: { kind?: string; title?: string; resource?: string },
) => [account, f.kind ?? '', f.title ?? '', f.resource ?? ''].join('|');

/**
 * The ids a finding stands for: one per bucket when the report grouped them
 * into one line, else its own. An old scan with one finding per bucket and a
 * new one with a group give the same ids, so a fix is still seen as fixed.
 */
export const findingIds = (
    account: string,
    f: {
        kind?: string;
        title?: string;
        resource?: string;
        resources?: string[];
    },
) =>
    f.resources?.length
        ? f.resources.map((resource) =>
              cloudFindingId(account, { ...f, resource }),
          )
        : [cloudFindingId(account, f)];

/** An ARN without its partition, region and account: what tells it apart. */
const resourceName = (id: string) => id.replace(/^arn:(?:[^:]*:){4}/, '');

/** A short stable hash (FNV-1a) of the sorted ids: one key per set of findings. */
function memberKey(ids: string[]) {
    let h = 0x811c9dc5;
    for (const ch of [...new Set(ids)].sort().join('\n'))
        h = Math.imul(h ^ ch.charCodeAt(0), 0x01000193) >>> 0;
    return h.toString(16).padStart(8, '0');
}

const rank: Record<QueueSeverity, number> = {
    critical: 0,
    high: 1,
    medium: 2,
    low: 3,
};
const sureRank = { confirmed: 0, checked: 1, reported: 2 };
/**
 * A code finding the second read did not judge still sorts ahead of a
 * repository check, as it did before the label told the two apart.
 */
const orderRank = (item: QueueItem) =>
    item.area === 'code'
        ? item.sure === 'confirmed'
            ? 0
            : 0.5
        : sureRank[item.sure];
// Within one severity: code a person can exploit, then secrets and agent
// files in the repository, then dependencies, then cloud settings.
const areaRank: Record<QueueArea, number> = {
    code: 0,
    repository: 1,
    dependency: 2,
    cloud: 3,
};

/** The severity shown stays the published one; only the order moves. */
const tier = (item: QueueItem) =>
    item.exploited ? rank.critical : rank[item.severity];

/** Worst first, then how sure, then area: the order of every list of items. */
export const compareQueueItems = (a: QueueItem, b: QueueItem) =>
    tier(a) - tier(b) ||
    orderRank(a) - orderRank(b) ||
    areaRank[a.area] - areaRank[b.area] ||
    Number(!!b.exploited) - Number(!!a.exploited);

const severityOf = (s: string): QueueSeverity =>
    s in rank ? (s as QueueSeverity) : 'low';

/**
 * An image check is titled by its reference alone, which reads fine under
 * "Images" but says nothing in a mixed queue: say what is wrong with it.
 */
export function checkTitle(c: { key: string; title: string; source?: string }) {
    if (!c.key.startsWith('image:')) return c.title;
    if (c.source?.includes('build context'))
        return 'FROM names no stage of this Dockerfile: ' + c.title;
    return 'Base image not pinned to a digest: ' + c.title;
}

/**
 * What to do about a package. A report from before the upgrade version was
 * kept has advisories that name a fix but no version here: no line, rather
 * than a wrong one.
 */
function packageFix(p: {
    ecosystem?: string;
    upgradeTo?: string;
    advisories: { fixed?: string }[];
}): { fix?: string } {
    if (p.upgradeTo) return { fix: 'Upgrade to ' + p.upgradeTo + '.' };
    if (p.ecosystem === 'GitHub Actions')
        return { fix: 'Upgrade to the fixed version the advisory names.' };
    return p.advisories.some((a) => a.fixed) ? {} : { fix: NO_FIXED_VERSION };
}

type PinnedRuntime = {
    securityReleases: number;
    upgradeTo?: string;
    endOfLife?: string;
};

/** What is wrong with a pinned Node.js version, in one sentence. */
export const runtimeProblem = (r: PinnedRuntime) =>
    r.endOfLife
        ? `This Node.js line stopped getting security fixes on ${r.endOfLife}.`
        : `${r.securityReleases} security ${r.securityReleases === 1 ? 'release' : 'releases'} came out after this version.`;

/** The one step that solves it. */
export const runtimeFix = (r: PinnedRuntime) =>
    r.endOfLife || !r.upgradeTo
        ? 'Move to a supported LTS line.'
        : `Upgrade to ${r.upgradeTo}, the latest of its line.`;

export function fixQueue(input: {
    findings?: {
        uuid: string;
        title: string;
        severity: string;
        status: string;
        filePath?: string;
        owner?: string;
        /** Code: a second read judged it (true), or it stands as reported. */
        evidence?: FindingReadinessEvidence;
        /** Code: for the open question of a blocked finding. */
        vulnerabilityClass?: string;
        startLine?: number;
    }[];
    checks?: {
        key: string;
        title: string;
        severity: string;
        source?: string;
        /** 'dev': development and test files, never queued. */
        group?: string;
        resources: { id: string; owner?: string }[];
        /** Replace the places in the prompt (one table row per line). */
        promptLines?: string[];
        promptHint?: string;
        fix?: { text: string };
    }[];
    packages?: {
        name: string;
        version: string;
        ecosystem?: string;
        urgency: string;
        /** `fixed` is the version that fixes it, when one is published. */
        upgradeTo?: string;
        /** Used in real attacks (see PackageAlert). */
        exploited?: true;
        advisories: { severity: string; fixed?: string }[];
        /** See PackageReach in advisory-details.ts. */
        reach?: { status: string; file?: string; line?: number };
        /** Workflow lines that use an action. */
        places?: string[];
    }[];
    /** Pinned runtimes to upgrade (see RuntimeAlert). */
    runtimes?: {
        version: string;
        path: string;
        line?: number;
        securityReleases: number;
        upgradeTo?: string;
        endOfLife?: string;
    }[];
    /** `id` is cloudFindingId; reports older than that carry none. */
    cloud?: {
        title: string;
        fix?: string;
        /** What is wrong and what can happen, in plain words. */
        what?: string;
        findings: { severity: string; id?: string }[];
        /** The ids of the cloud resources it is about. */
        resources?: string[];
    }[];
    /** Accounts whose sign-in or read failed; `cause` is the sentence to show. */
    unreadAccounts?: { name: string; connectionId?: string; cause: string }[];
}): QueueItem[] {
    const items: QueueItem[] = [
        ...(input.findings ?? [])
            .filter((f) => f.status === 'open')
            .map((f): QueueItem => {
                const readiness = findingReadiness(f.evidence, f);
                return {
                    key: 'code:' + f.uuid,
                    area: 'code',
                    severity: severityOf(f.severity),
                    // A blocked finding shows its open question, never its claim.
                    title: readiness.question ?? f.title,
                    readiness,
                    ...(f.filePath ? { where: f.filePath } : {}),
                    ...(f.owner ? { owner: f.owner } : {}),
                    // Its precondition or entry note is the finding's own text.
                    ...(readiness.tier !== 'blocked' && findingNeeds(f.evidence)
                        ? { needs: findingNeeds(f.evidence) }
                        : {}),
                    ...(findingTouches(f.evidence)
                        ? { touches: findingTouches(f.evidence) }
                        : {}),
                    // Confirmed only when the second read judged it: a failed or
                    // missing verdict is a report, not a confirmation.
                    sure:
                        f.evidence?.verified === true
                            ? 'confirmed'
                            : 'reported',
                    issueId: f.uuid,
                    link: { view: 'findings', peek: f.uuid },
                };
            }),
        ...(input.checks ?? [])
            .filter((c) => c.group !== 'dev' && c.group !== 'context')
            .map((c): QueueItem => ({
                key: c.key,
                area: 'repository',
                severity: severityOf(c.severity),
                title: checkTitle(c),
                ...(c.resources[0]
                    ? {
                          where:
                              c.resources[0].id +
                              (c.resources.length > 1
                                  ? ' +' + (c.resources.length - 1)
                                  : ''),
                      }
                    : {}),
                ...(c.resources[0]?.owner
                    ? { owner: c.resources[0].owner }
                    : {}),
                sure: 'checked',
                ...(c.fix?.text
                    ? {
                          fix: checkFix(c.key, c.fix.text),
                          ...(checkFix(c.key, c.fix.text) !== c.fix.text
                              ? { fullFix: c.fix.text }
                              : {}),
                      }
                    : {}),
                ...(c.source ? { what: c.source } : {}),
                places: c.promptLines?.length
                    ? c.promptLines
                    : c.resources.slice(0, 200).map((r) => r.id),
                ...(c.promptHint ? { promptHint: c.promptHint } : {}),
                link: { view: 'infrastructure', item: c.key },
            })),
        ...(input.packages ?? [])
            .filter((p) => p.urgency !== 'later')
            .map((p): QueueItem => ({
                key:
                    'package:' +
                    (p.ecosystem ?? 'npm') +
                    ':' +
                    p.name +
                    '@' +
                    p.version,
                area: 'dependency',
                severity: severityOf(p.advisories[0]?.severity ?? 'medium'),
                title: p.name + '@' + p.version,
                ...(p.reach?.file
                    ? {
                          where:
                              (p.reach.status === 'called'
                                  ? 'Called in '
                                  : 'Imported in ') +
                              p.reach.file +
                              ':' +
                              p.reach.line,
                      }
                    : p.reach?.status === 'unused'
                      ? {
                            where: 'Not imported by the code (it may still run as a tool)',
                        }
                      : p.places?.length
                        ? { where: 'Used in ' + p.places[0] }
                        : {}),
                sure: 'reported',
                // In development only it is planned, not first (see urgencyOf).
                ...(p.exploited && p.urgency === 'now'
                    ? { exploited: true as const }
                    : {}),
                ...packageFix(p),
                what:
                    p.advisories.length +
                    (p.advisories.length === 1 ? ' advisory' : ' advisories') +
                    ' listed for ' +
                    p.name +
                    '@' +
                    p.version +
                    (p.exploited ? ', used in real attacks' : ''),
                link: {
                    view: 'dependencies',
                    item: p.name + '@' + p.version,
                },
            })),
        ...(input.runtimes ?? []).map((r): QueueItem => {
            const where = r.path + (r.line ? ':' + r.line : '');
            return {
                key: 'runtime:node@' + r.version,
                area: 'dependency',
                severity: 'high',
                title: 'Node.js ' + r.version,
                where,
                places: [where],
                sure: 'checked',
                what: runtimeProblem(r),
                fix: runtimeFix(r),
                link: { view: 'dependencies' },
            };
        }),
        ...(input.cloud ?? []).map((c): QueueItem => {
            const members = c.findings.flatMap((f) => (f.id ? [f.id] : []));
            const key =
                'cloud:' + (members.length ? memberKey(members) : c.title);
            return {
                // By the findings it covers: the title is written by the ranking.
                key,
                ...(members.length ? { members } : {}),
                area: 'cloud',
                severity: c.findings
                    .map((f) => severityOf(f.severity))
                    .reduce<QueueSeverity>(
                        (worst, s) => (rank[s] < rank[worst] ? s : worst),
                        'low',
                    ),
                title: c.title,
                ...(c.what ? { what: c.what } : {}),
                ...(c.resources?.length
                    ? {
                          where:
                              resourceName(c.resources[0]) +
                              (c.resources.length > 1
                                  ? ' +' + (c.resources.length - 1)
                                  : ''),
                          places: c.resources.slice(0, 200),
                      }
                    : {}),
                sure: 'checked',
                ...(c.fix
                    ? {
                          fix: firstSentence(c.fix),
                          ...(firstSentence(c.fix) !== c.fix
                              ? { fullFix: c.fix }
                              : {}),
                      }
                    : {}),
                link: { view: 'infrastructure', item: key },
            };
        }),
        // A connected account the scan could not sign in to or read: nothing
        // was read from it, so it is high whatever the rest says.
        ...(input.unreadAccounts ?? []).map((a): QueueItem => ({
            key: 'cloud-unread:' + (a.connectionId ?? a.name),
            area: 'cloud',
            severity: 'high',
            title: 'Cloud account ' + a.name + ' was not read',
            sure: 'checked',
            fix: firstSentence(a.cause),
            ...(firstSentence(a.cause) !== a.cause ? { fullFix: a.cause } : {}),
            what: 'The scan could not read this connected account, so nothing in it was checked',
            link: {
                view: 'infrastructure',
                item: 'cloud-unread:' + (a.connectionId ?? a.name),
            },
        })),
    ];
    return items.sort(compareQueueItems);
}

/** Keys the earlier scan listed that the latest no longer does. */
export function fixedSince(earlier: string[], latest: string[]): string[] {
    const now = new Set(latest);
    return [...new Set(earlier)].filter((k) => !now.has(k));
}

/**
 * What moved between two queues. `comparable` says whether both scans read
 * the item's area in full: an item of an area that was not is neither new
 * nor fixed. A cloud item is the same item while any finding it covers is
 * still in the account (`present` tells, and defaults to the latest queue's
 * members), and is fixed only when all of them are gone; one without
 * recorded findings is never fixed.
 */
export function diffQueues(
    earlier: QueueItem[],
    latest: QueueItem[],
    comparable: (item: QueueItem) => boolean,
    present?: (id: string) => boolean,
): { new: QueueItem[]; fixed: QueueItem[]; open: QueueItem[] } {
    const nowKeys = new Set(latest.map((i) => i.key));
    const nowMembers = new Set(latest.flatMap((i) => i.members ?? []));
    const here = present ?? ((id: string) => nowMembers.has(id));
    const wasKeys = new Set(earlier.map((i) => i.key));
    const wasMembers = new Set(earlier.flatMap((i) => i.members ?? []));
    const open: QueueItem[] = [];
    const added: QueueItem[] = [];
    for (const item of latest) {
        if (
            wasKeys.has(item.key) ||
            (item.members ?? []).some((m) => wasMembers.has(m))
        )
            open.push(item);
        else if (comparable(item)) added.push(item);
    }
    const fixed = earlier.filter((item) => {
        if (item.members?.length) {
            if (item.members.some(here)) return false;
        } else if (item.area === 'cloud' || nowKeys.has(item.key)) return false;
        return comparable(item);
    });
    return { new: added, fixed, open };
}
