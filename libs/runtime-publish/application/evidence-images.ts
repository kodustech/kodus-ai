import { randomBytes } from 'crypto';

import { InvalidEvidenceKeyError } from '@libs/runtime/contracts/evidence';

import {
    contentTypeOfImage,
    EVIDENCE_IMAGE_TOKEN_BYTES,
    evidenceImageBaseOf,
    evidenceImageExpiryOf,
    evidenceImageTokenHash,
    evidenceImageUrl,
    type EvidenceImageLink,
    type EvidenceImageLinkStore,
    type ScreenshotPair,
    type ScreenshotRef,
    screenshotEvidenceKey,
} from '../domain/evidence-image-link';
import type { BrowserEvidenceImages } from '../domain/render-runtime-comment';

/** The screenshots of a Run's browser probes, read for the org of the Run target (the Run page's own source: the verdicts' lanes). */
export const RUNTIME_PUBLISH_BROWSER_SCREENSHOTS_TOKEN = Symbol.for('RuntimePublishBrowserScreenshots');
export interface BrowserScreenshotReader {
    pairsOf(scope: { organizationId: string; runId: string }, probeIds: readonly string[]): Promise<Map<string, ScreenshotPair>>;
}

/** Mints the comment's image links: what the comment publisher calls. */
export const RUNTIME_PUBLISH_EVIDENCE_IMAGES_TOKEN = Symbol.for('RuntimePublishEvidenceImages');
export interface EvidenceImagesPort {
    imagesFor(input: { organizationId: string; runId: string; requestedAt: string; probeIds: readonly string[] }): Promise<Record<string, BrowserEvidenceImages>>;
}

/** A fresh token: crypto random, never derived from an id. */
export const mintEvidenceImageToken = (random: (n: number) => Buffer = randomBytes): string => random(EVIDENCE_IMAGE_TOKEN_BYTES).toString('base64url');

/**
 * One public link per screenshot the comment shows (docs/runtime/evidence-images.md):
 * a 256-bit random token, stored as its SHA-256 with the exact evidence key,
 * the content type and the expiry (the Run's request time plus the evidence
 * retention). The org and Run come from the Run target the publisher already
 * checked, never from the message; only screenshot types of browser probes
 * are ever minted.
 */
export class EvidenceImageMinter implements EvidenceImagesPort {
    constructor(
        private readonly store: EvidenceImageLinkStore,
        private readonly screenshots: BrowserScreenshotReader,
        /** The API's public URL (API_URL): absent, no image is minted. */
        private readonly apiPublicUrl: string | undefined,
        private readonly now: () => Date = () => new Date(),
        private readonly random: (n: number) => Buffer = randomBytes,
    ) {}

    async imagesFor(input: { organizationId: string; runId: string; requestedAt: string; probeIds: readonly string[] }): Promise<Record<string, BrowserEvidenceImages>> {
        if (!input.probeIds.length || !evidenceImageBaseOf(this.apiPublicUrl)) return {};
        const now = this.now();
        const expiresAt = evidenceImageExpiryOf(input.requestedAt);
        if (!expiresAt || expiresAt <= now) return {};
        const scope = { organizationId: input.organizationId, runId: input.runId };
        const pairs = await this.screenshots.pairsOf(scope, input.probeIds);
        const links: EvidenceImageLink[] = [];
        const out: Record<string, BrowserEvidenceImages> = {};
        const mint = (side: 'base' | 'pr', ref: ScreenshotRef | undefined): string | undefined => {
            if (!ref) return undefined;
            let key: string;
            try {
                key = screenshotEvidenceKey(scope, side, ref);
            } catch (error) {
                // A ref with no valid key (not an image type, a step id that is not a uuid) gets no link; anything else is a bug and is not hidden.
                if (error instanceof InvalidEvidenceKeyError) return undefined;
                throw error;
            }
            const token = mintEvidenceImageToken(this.random);
            links.push({
                tokenHash: evidenceImageTokenHash(token),
                organizationId: scope.organizationId,
                runId: scope.runId,
                evidenceKey: key,
                contentType: contentTypeOfImage(ref.type),
                expiresAt: expiresAt.toISOString(),
                createdAt: now.toISOString(),
            });
            return evidenceImageUrl(this.apiPublicUrl, token);
        };
        for (const probeId of input.probeIds) {
            const pair = pairs.get(probeId);
            if (!pair) continue;
            const base = mint('base', pair.base);
            const pr = mint('pr', pair.pr);
            if (base || pr) out[probeId] = { ...(base ? { base } : {}), ...(pr ? { pr } : {}) };
        }
        if (!links.length) return {};
        await this.store.insert(links);
        return out;
    }
}
