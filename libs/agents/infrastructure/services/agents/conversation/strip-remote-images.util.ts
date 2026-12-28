/**
 * Model-written markdown is posted to a git forge, and the forge fetches
 * every remote image when the comment renders. Replace each remote image
 * with its alt text so a reply never makes the forge request an address
 * Kodus did not produce. Regular links and code (fenced or inline) are
 * left untouched.
 *
 * Apply this only to model-generated text, not to Kodus' own templates.
 */

const REMOTE_URL = String.raw`(?:https?:)?//`;
const URL_BODY = String.raw`(?:[^()\s>]|\([^)]*\))*`;
const TITLE = String.raw`(?:\s+(?:"[^"]*"|'[^']*'))?`;

// Named backreferences: inside SCANNER every pattern sits in an outer group,
// so a numbered one would point at the wrong group.
const FENCED_CODE = String.raw`^ {0,3}(?<fence>\`{3,}|~{3,})[^\n]*\n[\s\S]*?(?:^ {0,3}\k<fence>[\`~]*[ \t]*$|(?![\s\S]))`;
const INLINE_CODE = String.raw`(?<ticks>\`+)(?!\`)[\s\S]*?[^\`]\k<ticks>(?!\`)`;
const INLINE_IMAGE = String.raw`!\[([^\]]*)\]\(\s*<?${REMOTE_URL}${URL_BODY}>?${TITLE}\s*\)`;
const REFERENCE_IMAGE = String.raw`!\[([^\]]*)\](?:\[([^\]]*)\])?`;
const HTML_IMAGE = String.raw`<img\b[^>]*>`;

const SCANNER = new RegExp(
    `(${FENCED_CODE})|(${INLINE_CODE})|(${INLINE_IMAGE})|(${HTML_IMAGE})|(${REFERENCE_IMAGE})`,
    'gim',
);

const REFERENCE_DEFINITION = new RegExp(
    String.raw`^ {0,3}\[([^\]]+)\]:\s*<?${REMOTE_URL}\S*`,
    'gim',
);

function altOrDefault(alt: string | undefined): string {
    const text = (alt ?? '').replace(/\s+/g, ' ').trim();
    return text || 'image';
}

function htmlAlt(tag: string): string {
    const match = /\balt\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(tag);
    return altOrDefault(match?.[1] ?? match?.[2] ?? match?.[3]);
}

function hasRemoteSrc(tag: string): boolean {
    return new RegExp(
        String.raw`\b(?:src|srcset)\s*=\s*["']?\s*${REMOTE_URL}`,
        'i',
    ).test(tag);
}

export function stripRemoteImages(text: string): string {
    if (!text || !/!\[|<img/i.test(text)) {
        return text;
    }

    const remoteRefs = new Set<string>();
    for (const m of text.matchAll(REFERENCE_DEFINITION)) {
        remoteRefs.add(m[1].trim().toLowerCase());
    }

    return text.replace(SCANNER, (match, ...groups: unknown[]) => {
        // Groups (0-based): 0 fenced, 2 inline code, 4 inline image (5 alt),
        // 6 html img, 7 reference image (8 alt, 9 ref)
        const g = groups as (string | undefined)[];
        if (g[0] !== undefined || g[2] !== undefined) {
            return match;
        }
        if (g[4] !== undefined) {
            return altOrDefault(g[5]);
        }
        if (g[6] !== undefined) {
            return hasRemoteSrc(match) ? htmlAlt(match) : match;
        }
        if (g[7] !== undefined) {
            const alt = g[8] ?? '';
            const ref = (g[9] ?? alt).trim().toLowerCase();
            return remoteRefs.has(ref) ? altOrDefault(alt) : match;
        }
        return match;
    });
}
