import { createHash } from 'crypto';

import { evidenceKey, EVIDENCE_RETENTION_DAYS, type EvidenceSide, InvalidEvidenceKeyError } from '@libs/runtime/contracts/evidence';
import type { ProbeVerdict } from '@libs/runtime/run/run-state';

// Public links to the screenshots of a browser probe, for the PR comment
// (docs/runtime/evidence-images.md). GitHub fetches a comment's images
// through its camo proxy without any login, so each image the comment shows
// gets a long random token: anyone with the link sees that one image, until
// the evidence's retention ends. Only a browser probe's screenshots get one,
// never logs, HAR, traces, the app's output or any other evidence type.
//
// The product Postgres keeps the SHA-256 of the token (`runtime_evidence_links`),
// never the token, with the exact evidence key it serves.

/** The only evidence types a public link may serve: a browser probe's screenshots. */
export const EVIDENCE_IMAGE_TYPES = [
    'screenshot-0', 'screenshot-1', 'screenshot-2', 'screenshot-3', 'screenshot-4',
    'screenshot-5', 'screenshot-6', 'screenshot-7', 'screenshot-8', 'screenshot-9',
] as const;
export type EvidenceImageType = (typeof EVIDENCE_IMAGE_TYPES)[number];
export const isEvidenceImageType = (t: unknown): t is EvidenceImageType => (EVIDENCE_IMAGE_TYPES as readonly unknown[]).includes(t);

/** The content types a public link is served as: the stored one, never the object store's. */
export const EVIDENCE_IMAGE_CONTENT_TYPES = ['image/png', 'image/gif'] as const;
export type EvidenceImageContentType = (typeof EVIDENCE_IMAGE_CONTENT_TYPES)[number];
export const isEvidenceImageContentType = (t: unknown): t is EvidenceImageContentType => (EVIDENCE_IMAGE_CONTENT_TYPES as readonly unknown[]).includes(t);

/** A screenshot is stored as a PNG (evidence.ts evidenceUploadLimit). */
export const contentTypeOfImage = (_type: EvidenceImageType): EvidenceImageContentType => 'image/png';

/** The most bytes an image link serves: a screenshot's upload ceiling (2 MiB). */
export const EVIDENCE_IMAGE_MAX_BYTES = 2 * 1024 * 1024;

/** 32 random bytes as base64url, no padding: 256 bits, 43 characters. */
export const EVIDENCE_IMAGE_TOKEN_BYTES = 32;
const TOKEN = /^[A-Za-z0-9_-]{43}$/;
export const isEvidenceImageToken = (t: unknown): t is string => typeof t === 'string' && TOKEN.test(t);

/** What the store keys a link by: the token's SHA-256, hex. The token itself is never stored. */
export const evidenceImageTokenHash = (token: string): string => createHash('sha256').update(token, 'utf8').digest('hex');

/** The public URL of one image: the API's public origin, then the token. */
export const EVIDENCE_IMAGE_PATH = 'runtime/public/evidence';
/** The API's public origin as links use it: an http(s) URL without a trailing slash; undefined for a missing or odd one. */
export function evidenceImageBaseOf(apiPublicUrl: string | undefined): string | undefined {
    const base = apiPublicUrl?.trim().replace(/\/+$/, '');
    return base && /^https?:\/\/[A-Za-z0-9._~:/@%-]+$/.test(base) ? base : undefined;
}
export function evidenceImageUrl(apiPublicUrl: string | undefined, token: string): string | undefined {
    const base = evidenceImageBaseOf(apiPublicUrl);
    if (!base || !isEvidenceImageToken(token)) return undefined;
    return `${base}/${EVIDENCE_IMAGE_PATH}/${token}`;
}

/**
 * The last moment an image link serves: the Run's request time plus the
 * evidence retention. Every object of the Run was written after the request,
 * so each one is still stored at that moment; the link never outlives it.
 */
export const evidenceImageExpiryOf = (requestedAt: string): Date | undefined => {
    const at = Date.parse(requestedAt);
    return Number.isFinite(at) ? new Date(at + EVIDENCE_RETENTION_DAYS * 24 * 60 * 60 * 1000) : undefined;
};

/** One stored link: the token's hash and the exact evidence object it serves, of one org's Run. */
export interface EvidenceImageLink {
    tokenHash: string;
    organizationId: string;
    runId: string;
    evidenceKey: string;
    contentType: EvidenceImageContentType;
    expiresAt: string;
    createdAt: string;
}

export const RUNTIME_EVIDENCE_IMAGE_LINK_STORE_TOKEN = Symbol.for('RuntimeEvidenceImageLinkStore');

export interface EvidenceImageLinkStore {
    insert(links: readonly EvidenceImageLink[]): Promise<void>;
    /** The link of this token hash, when it has not expired at `now`; null otherwise. */
    findLive(tokenHash: string, now: Date): Promise<EvidenceImageLink | null>;
}

/** One side's screenshot of a probe round: its observer step and the screenshot's type. */
export interface ScreenshotRef {
    stepId: string;
    type: EvidenceImageType;
}

/** The screenshots the comment shows for one browser probe: the same step on main and on the PR. */
export interface ScreenshotPair {
    base?: ScreenshotRef;
    pr?: ScreenshotRef;
}

/**
 * The step whose screenshots the comment shows, from the verdict's replay
 * lanes only (replay-lanes.ts): the step whose screenshot changed the most
 * (its pixel diff), else the last screenshot at or before the first step
 * where the sides part, else the last screenshot. Nothing for a probe
 * without a browser lane on either side.
 */
export function screenshotPairOf(verdict: Pick<ProbeVerdict, 'lanes'>): ScreenshotPair | undefined {
    const lanes = verdict.lanes;
    const base = lanes?.base?.browser?.steps ?? [];
    const pr = lanes?.pr?.browser?.steps ?? [];
    if (!lanes || (!base.length && !pr.length)) return undefined;
    const shotAt = (steps: typeof base, index: number) => {
        const type = steps.find((s) => s.index === index)?.screenshot;
        return isEvidenceImageType(type) ? type : undefined;
    };
    const indexes = [...new Set([...base, ...pr].map((s) => s.index))]
        .filter((i) => shotAt(base, i) || shotAt(pr, i))
        .sort((a, b) => a - b);
    if (!indexes.length) return undefined;
    let chosen: number | undefined;
    let best = -1;
    for (const s of pr) {
        if (s.ratio !== undefined && s.ratio > best && indexes.includes(s.index)) {
            best = s.ratio;
            chosen = s.index;
        }
    }
    if (chosen === undefined && lanes.firstStepDifference !== undefined) {
        chosen = [...indexes].reverse().find((i) => i <= lanes.firstStepDifference!);
    }
    chosen ??= indexes[indexes.length - 1];
    const side = (steps: typeof base, stepId: string | undefined): ScreenshotRef | undefined => {
        const type = shotAt(steps, chosen!);
        return type && stepId ? { stepId, type } : undefined;
    };
    const pair = { base: side(base, lanes.base?.stepId), pr: side(pr, lanes.pr?.stepId) };
    if (!pair.base && !pair.pr) return undefined;
    return { ...(pair.base ? { base: pair.base } : {}), ...(pair.pr ? { pr: pair.pr } : {}) };
}

/**
 * The evidence key of one side's screenshot, for the org and Run the
 * publisher read from the product's Run target: never from the message.
 * Throws for anything evidenceKey refuses (a step id that is no uuid).
 */
export function screenshotEvidenceKey(scope: { organizationId: string; runId: string }, side: Exclude<EvidenceSide, 'setup'>, ref: ScreenshotRef): string {
    if (!isEvidenceImageType(ref.type)) throw new InvalidEvidenceKeyError('not an image evidence type');
    return evidenceKey({ organizationId: scope.organizationId, runId: scope.runId, side, stepId: ref.stepId, type: ref.type });
}

/** Whether a stored key is one image of this org's Run: the serving side's last check before it reads the object. */
export function isImageKeyOf(link: Pick<EvidenceImageLink, 'organizationId' | 'runId' | 'evidenceKey'>): boolean {
    const parts = link.evidenceKey.split('/');
    return (
        parts.length === 5 &&
        parts[0] === link.organizationId &&
        parts[1] === link.runId &&
        (parts[2] === 'base' || parts[2] === 'pr') &&
        isEvidenceImageType(parts[4])
    );
}
