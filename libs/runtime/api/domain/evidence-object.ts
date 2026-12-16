// What the API reads of one evidence object for the public image links
// (libs/runtime-publish/domain/evidence-image-link.ts): the bytes of the
// exact key, server side, bounded. Never a URL that leaves the API.

export const RUNTIME_EVIDENCE_OBJECT_READER = Symbol.for('RuntimeApi.EvidenceObjectReader');

export interface EvidenceObjectReader {
    /**
     * The object's bytes, at most `maxBytes`; null when the store has no such
     * object or it is larger. Throws when the store cannot be reached.
     */
    read(key: string, maxBytes: number): Promise<Buffer | null>;
}

/** The first bytes of each image type a link serves: an object that does not start with them is not served. */
const SIGNATURES: Record<string, readonly Buffer[]> = {
    'image/png': [Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])],
    'image/gif': [Buffer.from('GIF87a', 'ascii'), Buffer.from('GIF89a', 'ascii')],
};

/** Whether the bytes are an image of the stored content type (its file signature). */
export function hasImageSignature(body: Buffer, contentType: string): boolean {
    return (SIGNATURES[contentType] ?? []).some((sig) => body.length >= sig.length && body.subarray(0, sig.length).equals(sig));
}

/** The longest a shared cache (GitHub's camo) keeps one image: a day, and never past the link's expiry. */
export const EVIDENCE_IMAGE_MAX_AGE_SECONDS = 86_400;
