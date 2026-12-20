const norm = (f) => String(f || '').replace(/\\/g, '/').replace(/^\.?\/+/, '');
const SCORING_VERSION = 6;

function findingKey(caseId, f) {
    return `${caseId}|${f.vulnerabilityClass}|${norm(f.filePath)}|${f.symbol || ''}|${f.startLine}`;
}

function lineRange(line) {
    const m = String(line).match(/^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/);
    return m ? [Number(m[1]), Number(m[2] ?? m[1])] : [NaN, NaN];
}

function matches(finding, advisory) {
    // An unmapped advisory is not evidence for any of the measured classes.
    // `alsoClasses`: other lenses whose finding names the same bug (a model
    // tool that refunds any order is also missing access control).
    if (!advisory.class) return false;
    if (finding.vulnerabilityClass !== advisory.class && !(advisory.alsoClasses ?? []).includes(finding.vulnerabilityClass)) return false;
    return advisory.locations.some((l) => {
        const [from, to] = lineRange(l.line);
        return norm(l.file) === norm(finding.filePath) &&
            from <= (finding.endLine ?? finding.startLine) + 15 &&
            to >= finding.startLine - 15;
    });
}

/**
 * Each finding consumes at most one advisory, and each advisory only once.
 * A maximum matching (augmenting paths), so how many advisories are found
 * does not depend on the order the findings come back in.
 */
function assignAdvisories(findings, advisories) {
    const holder = new Map(); // advisory -> index of the finding holding it
    const claim = (i, seen) => {
        for (const a of advisories) {
            if (seen.has(a) || !matches(findings[i], a)) continue;
            seen.add(a);
            if (!holder.has(a) || claim(holder.get(a), seen)) {
                holder.set(a, i);
                return true;
            }
        }
        return false;
    };
    findings.forEach((_, i) => claim(i, new Set()));
    const assignments = findings.map(() => undefined);
    for (const [a, i] of holder) assignments[i] = a;
    return { assignments, consumed: new Set(holder.keys()) };
}


const SEVERITY_ORDER = ['info', 'low', 'medium', 'high', 'critical'];

const sameClass = (finding, cls, also = []) => !!cls && (finding.vulnerabilityClass === cls || also.includes(finding.vulnerabilityClass));
const overlapsLines = (finding, from, to) => finding.startLine <= to && (finding.endLine ?? finding.startLine) >= from;

/** The finding sits on a line of the advisory's own location (no window). */
function atRealSpot(finding, advisory) {
    return advisory.locations.some((l) => {
        const [from, to] = lineRange(l.line);
        return sameClass(finding, advisory.class, advisory.alsoClasses) && norm(l.file) === norm(finding.filePath) && overlapsLines(finding, from, to);
    });
}

/**
 * A decoy is hit by location and class only: the finding's file, its lines
 * against the decoy's window and its class. Never its title or description,
 * so a reworded finding scores the same. A decoy with `maxSeverity` accepts a
 * finding at or below that severity (listed, lower).
 */
function hitsDecoy(finding, decoy) {
    if (!sameClass(finding, decoy.class, decoy.alsoClasses) || norm(decoy.file) !== norm(finding.filePath)) return false;
    if (!overlapsLines(finding, decoy.lines[0], decoy.lines[1])) return false;
    if (decoy.maxSeverity) {
        const rank = SEVERITY_ORDER.indexOf(finding.severity);
        if (rank !== -1 && rank <= SEVERITY_ORDER.indexOf(decoy.maxSeverity)) return false;
    }
    return true;
}

/**
 * Real spots keep matches()/assignAdvisories; a decoy hit is taken out first,
 * so it never consumes the neighbouring real advisory inside the 15-line
 * window. A finding on a line of the real location itself stays a real
 * candidate even where it also touches a decoy window.
 */
function scoreDecoys(findings, advisories, decoys) {
    const decoyOf = findings.map((f) => (advisories.some((a) => atRealSpot(f, a)) ? undefined : decoys.find((d) => hitsDecoy(f, d))));
    const rest = findings.map((f, i) => i).filter((i) => !decoyOf[i]);
    const inner = assignAdvisories(rest.map((i) => findings[i]), advisories);
    const assignments = findings.map(() => undefined);
    rest.forEach((i, k) => { assignments[i] = inner.assignments[k]; });
    return { assignments, consumed: inner.consumed, decoyOf };
}

/** Advisories whose file no lens read in the run: the miss is coverage, not the lens. */
function skippedRealSpots(advisories, examinedFiles) {
    const read = new Set((examinedFiles ?? []).map(norm));
    return advisories.filter((a) => a.class && !a.locations.some((l) => read.has(norm(l.file))));
}

/** A verdict certifies this exact claim, not every future claim at its location. */
function judgmentDigest(finding) {
    const { createHash } = require('crypto');
    const contents = {
        class: finding.vulnerabilityClass ?? finding.class,
        file: norm(finding.filePath ?? finding.file),
        lines: finding.lines ?? [finding.startLine, finding.endLine],
        symbol: finding.symbol ?? '',
        title: finding.title ?? '',
        description: finding.description ?? '',
    };
    return createHash('sha256').update(JSON.stringify(contents)).digest('hex');
}

function judgmentFor(caseId, finding, adjudications) {
    const asFinding = {
        vulnerabilityClass: finding.vulnerabilityClass ?? finding.class,
        filePath: finding.filePath ?? finding.file,
        symbol: finding.symbol,
        startLine: finding.startLine ?? finding.lines?.[0],
    };
    const key = findingKey(caseId, asFinding);
    const saved = adjudications._metadata?.judgments?.[key];
    const records = Array.isArray(saved) ? saved : saved ? [saved] : [];
    if (records.length === 0) return undefined;
    const digest = judgmentDigest(finding);
    const record = records.find(r => r.findingSha256 === digest &&
        /^[a-f0-9]{64}$/.test(r.sourceResultSha256 ?? '') && r.judge && r.date);
    const verdict = record?.verdict;
    return verdict === 'real' || verdict === 'false' ? verdict : undefined;
}

module.exports = { norm, SCORING_VERSION, SEVERITY_ORDER, hitsDecoy, scoreDecoys, skippedRealSpots, findingKey, lineRange, matches, assignAdvisories, judgmentDigest, judgmentFor };
