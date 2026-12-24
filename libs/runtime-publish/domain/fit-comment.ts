/**
 * A report comment within the size a forge accepts. The comment is built as parts; when the whole is over the bound,
 * the largest part that can give something up goes first: an item takes its short form, from the last one back, then
 * items leave from the end and a line says how many. A part with `keepItems` never loses an item (the findings):
 * its items only take their short form, after every other part has given what it can. A note says the comment was
 * shortened. Pure: strings in, a string out.
 */

/**
 * The bound of a rendered report comment, in characters. The smallest body the supported forges accept is Bitbucket's
 * 32,768 characters (GitHub: 65,536; Azure Repos and GitLab accept more), and the publisher adds its marker after.
 */
export const REPORT_COMMENT_MAX_CHARS = 30_000;

export interface CommentItem {
    full: string[];
    /** What stays of the item when the comment is too long. Absent: the item is whole or left out. */
    short?: string[];
}

export interface CommentPart {
    /** Lines before the items: the title, a table's header, a fence's opening. Always kept. */
    head: string[];
    items: CommentItem[];
    /** Lines after the items: a fence's closing words, a block's end. Always kept. */
    tail?: string[];
    /** Every item stays listed, whole or short. */
    keepItems?: boolean;
    /** Says how many items were left out, after the ones that stay. */
    more?: (left: number) => string[];
    /** Kept when nothing else fits: the verdict, the findings, the footer. */
    essential?: boolean;
}

export const fixedPart = (lines: string[], essential = false): CommentPart => ({ head: lines, items: [], ...(essential ? { essential } : {}) });

interface PartState {
    part: CommentPart;
    /** Items shown; the rest were left out. */
    kept: number;
    /** Items from this index on are shown in their short form. */
    shortFrom: number;
    size: number;
}

const linesOf = (s: PartState): string[] => [
    ...s.part.head,
    ...s.part.items.slice(0, s.kept).flatMap((item, i) => (i >= s.shortFrom && item.short ? item.short : item.full)),
    ...(s.kept < s.part.items.length && s.part.more ? s.part.more(s.part.items.length - s.kept) : []),
    ...(s.part.tail ?? []),
];

/** Characters of the lines once joined, counting each line's break. */
const sizeOf = (lines: string[]): number => lines.reduce((n, l) => n + l.length + 1, 0);

/** One step shorter; false when the part has nothing left to give. */
function shorten(s: PartState): boolean {
    while (s.shortFrom > 0) {
        s.shortFrom--;
        if (s.shortFrom < s.kept && s.part.items[s.shortFrom].short) return true;
    }
    if (s.part.keepItems || s.kept === 0) return false;
    s.kept--;
    return true;
}

/**
 * The parts joined, shortened until they fit `maxChars`. `note` goes before the last part (the footer) when anything
 * was shortened.
 */
export function fitComment(parts: CommentPart[], maxChars: number, note: string[]): string {
    const states: PartState[] = parts.map((part) => ({ part, kept: part.items.length, shortFrom: part.items.length, size: 0 }));
    for (const s of states) s.size = sizeOf(linesOf(s));
    const total = () => states.reduce((n, s) => n + s.size, 0);
    if (total() <= maxChars) return states.flatMap(linesOf).join('\n');

    const budget = maxChars - sizeOf(note);
    const giveUp = (candidates: () => PartState[]) => {
        const spent = new Set<PartState>();
        while (total() > budget) {
            const largest = candidates()
                .filter((s) => !spent.has(s))
                .sort((a, b) => b.size - a.size)[0];
            if (!largest) return;
            if (shorten(largest)) largest.size = sizeOf(linesOf(largest));
            else spent.add(largest);
        }
    };
    giveUp(() => states.filter((s) => !s.part.keepItems));
    giveUp(() => states.filter((s) => s.part.keepItems));
    // Nothing more to give and still too long: only what must stay, each item in its shortest form.
    const shown = total() > budget ? states.filter((s) => s.part.essential) : states;
    const body = shown.slice(0, -1).flatMap(linesOf);
    const last = shown.length ? linesOf(shown[shown.length - 1]) : [];
    const out = [...body, ...note, ...last].join('\n');
    return out.length <= maxChars ? out : out.slice(0, maxChars);
}
