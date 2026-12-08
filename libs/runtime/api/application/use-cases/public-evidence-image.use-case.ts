import { Inject, Injectable, NotFoundException } from '@nestjs/common';

import {
    EVIDENCE_IMAGE_MAX_BYTES,
    type EvidenceImageContentType,
    evidenceImageTokenHash,
    type EvidenceImageLinkStore,
    isEvidenceImageContentType,
    isEvidenceImageToken,
    isImageKeyOf,
    RUNTIME_EVIDENCE_IMAGE_LINK_STORE_TOKEN,
} from '@libs/runtime-publish/domain/evidence-image-link';

import { EVIDENCE_IMAGE_MAX_AGE_SECONDS, type EvidenceObjectReader, hasImageSignature, RUNTIME_EVIDENCE_OBJECT_READER } from '../../domain/evidence-object';
import { type Clock, RUNTIME_CLOCK } from '../../domain/ports';

export interface PublicEvidenceImage {
    body: Buffer;
    contentType: EvidenceImageContentType;
    /** How long a shared cache may keep it: at most a day, never past the link's expiry. */
    maxAgeSeconds: number;
}

/**
 * GET /runtime/public/evidence/:token: one screenshot of a browser probe,
 * for the PR comment's images (docs/runtime/evidence-images.md). No login:
 * the token is the credential. The link is found by the token's SHA-256,
 * and it serves only the exact key it was minted for, while it lives, and
 * only as an image of its stored type. Every refusal is the same 404.
 */
@Injectable()
export class GetPublicEvidenceImageUseCase {
    constructor(
        @Inject(RUNTIME_EVIDENCE_IMAGE_LINK_STORE_TOKEN)
        private readonly links: Pick<EvidenceImageLinkStore, 'findLive'>,
        @Inject(RUNTIME_EVIDENCE_OBJECT_READER)
        private readonly objects: EvidenceObjectReader,
        @Inject(RUNTIME_CLOCK)
        private readonly now: Clock,
    ) {}

    async execute(token: unknown): Promise<PublicEvidenceImage> {
        // A malformed token never reaches the database.
        if (!isEvidenceImageToken(token)) throw notFound();
        const now = this.now();
        const link = await this.links.findLive(evidenceImageTokenHash(token), now);
        if (!link || Date.parse(link.expiresAt) <= now.getTime()) throw notFound();
        // The stored row names one image of one org's Run: anything else is never read.
        if (!isEvidenceImageContentType(link.contentType) || !isImageKeyOf(link)) throw notFound();
        const body = await this.objects.read(link.evidenceKey, EVIDENCE_IMAGE_MAX_BYTES);
        if (!body || !hasImageSignature(body, link.contentType)) throw notFound();
        const left = Math.floor((Date.parse(link.expiresAt) - now.getTime()) / 1000);
        return { body, contentType: link.contentType, maxAgeSeconds: Math.max(0, Math.min(EVIDENCE_IMAGE_MAX_AGE_SECONDS, left)) };
    }
}

const notFound = () => new NotFoundException('Not found');
