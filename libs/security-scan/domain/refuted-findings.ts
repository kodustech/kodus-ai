import { maskCredentials } from './credential-shapes';
import type { ScanFinding } from './security-scan.types';

/** The most set-aside findings a scan keeps. */
export const MAX_REFUTED_KEPT = 50;
const MAX_RATIONALE = 300;
const MAX_TITLE = 160;

/**
 * A finding the independent check refuted, and why, as the scan keeps it:
 * shown so a team sees what was looked at and set aside. Never read back
 * into a scan: a refutation does not suppress a later finding, and the
 * rationale is model text, not an instruction.
 */
export interface RefutedRecord {
    title: string;
    filePath: string;
    startLine: number;
    vulnerabilityClass: ScanFinding['vulnerabilityClass'];
    cwe?: string;
    rationale: string;
}

// Control and text-direction characters, which could hide or reorder text.
const CONTROL =
    // eslint-disable-next-line no-control-regex
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

const clean = (text: string, max: number) => {
    const flat = maskCredentials(text.replace(CONTROL, ' '))
        .replace(/\s+/g, ' ')
        .trim();
    return flat.length > max
        ? `${flat.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, '')}…`
        : flat;
};

const keyOf = (
    r: Pick<RefutedRecord, 'filePath' | 'startLine' | 'vulnerabilityClass'>,
) => `${r.filePath}:${r.startLine}:${r.vulnerabilityClass}`;

/**
 * What a slice refuted, added to what the scan kept before: one record per
 * place and class (a redelivered slice does not add it twice), at most
 * MAX_REFUTED_KEPT.
 */
export function mergeRefuted(
    kept: readonly RefutedRecord[] | undefined,
    refuted: readonly { finding: ScanFinding; rationale: string }[],
): RefutedRecord[] {
    const out = [...(kept ?? [])];
    const seen = new Set(out.map(keyOf));
    for (const { finding, rationale } of refuted) {
        if (out.length >= MAX_REFUTED_KEPT) break;
        const record: RefutedRecord = {
            title: clean(finding.title ?? '', MAX_TITLE),
            filePath: finding.filePath,
            startLine: finding.startLine,
            vulnerabilityClass: finding.vulnerabilityClass,
            ...(finding.cwe ? { cwe: finding.cwe } : {}),
            rationale: clean(rationale ?? '', MAX_RATIONALE),
        };
        const key = keyOf(record);
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(record);
    }
    return out.slice(0, MAX_REFUTED_KEPT);
}
