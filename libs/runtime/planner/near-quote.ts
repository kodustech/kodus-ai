// A model asked to copy a sentence slips: it drops the emphasis marks, or writes a word of a mixed-language text in the
// other language ("card Brendi in Minhas" as "card Brendi em Minhas"), twice in a row on the same sentence. What counts is
// the author's sentence, so the span of the author's text the quote stands for is found and that span is what is kept.

/** Fewer words than this say too little for a slip to be told from another sentence. */
const MIN_WORDS = 6;
/** One word in this many may differ, and never more than MAX_SLIPS. */
const WORDS_PER_SLIP = 8;
const MAX_SLIPS = 3;
/** A longer quote is no sentence: it is refused whatever it says. */
const MAX_WORDS = 200;

/** A slip on one of these is another statement: a number, or a word that turns the sentence around. */
const NEVER_A_SLIP =
    /\p{N}|^(?:not|no|non|never|none|nor|neither|cannot|without|unless|except|only|isn|aren|doesn|don|didn|won|wasn|weren|shouldn|mustn|can|cant|n[ãa]o|nunca|nem|nenhum|nenhuma|sem|exceto|apenas|s[óo]|somente|menos|sin|nunca|jam[áa]s|solo|ne|pas|sans|jamais|nicht|kein|keine|ohne|nur)$/u;

interface Word {
    text: string;
    start: number;
    end: number;
}

const wordsOf = (text: string): Word[] => [...text.matchAll(/[\p{L}\p{N}]+/gu)].map((m) => ({ text: m[0].toLowerCase(), start: m.index, end: m.index + m[0].length }));

/** What leaving a word out, or writing it as another, costs: one slip, or more than any quote may have. */
const slip = (...words: string[]) => (words.some((w) => NEVER_A_SLIP.test(w)) ? Number.POSITIVE_INFINITY : 1);

/**
 * The span of `text` that `quote` copies with at most a few words wrong; undefined when none is that close, or when two
 * are equally close and say different things. Punctuation and case are not compared; a number or a negation must match.
 */
export function nearQuoteOf(quote: string, text: string): string | undefined {
    const asked = wordsOf(quote);
    const held = wordsOf(text);
    if (asked.length < MIN_WORDS || asked.length > MAX_WORDS) return undefined;
    const allowed = Math.min(MAX_SLIPS, Math.max(1, Math.floor(asked.length / WORDS_PER_SLIP)));

    // Edit distance by words where the span may start and end anywhere in the text: row[j] is the best way to have copied
    // the words so far with the span ending before word j of the text, and where that span started.
    let row = Array.from({ length: held.length + 1 }, (_, j) => ({ cost: 0, from: j }));
    for (const word of asked) {
        const next = [{ cost: row[0].cost + slip(word.text), from: 0 }];
        for (let j = 1; j <= held.length; j++) {
            const there = held[j - 1].text;
            const ways = [
                { cost: row[j - 1].cost + (there === word.text ? 0 : slip(there, word.text)), from: row[j - 1].from },
                { cost: row[j].cost + slip(word.text), from: row[j].from },
                { cost: next[j - 1].cost + slip(there), from: next[j - 1].from },
            ];
            next.push(ways.reduce((best, w) => (w.cost < best.cost ? w : best)));
        }
        row = next;
    }
    const least = row.reduce((best, r) => Math.min(best, r.cost), Number.POSITIVE_INFINITY);
    if (least > allowed) return undefined;
    const spans = row.flatMap((r, end) => (r.cost === least && r.from < end ? [{ from: r.from, end }] : []));
    if (!spans.length) return undefined;
    // A slip on the last word ends the span on it or right before it: one place of the text, told by its longest span.
    const best = spans.reduce((a, b) => (b.end - b.from > a.end - a.from ? b : a));
    const said = (s: { from: number; end: number }) => held.slice(s.from, s.end).map((w) => w.text).join(' ');
    const another = spans.some((s) => (s.end <= best.from || s.from >= best.end) && said(s) !== said(best));
    if (another) return undefined;
    // With the marks that touch it: half of a pair of asterisks would spill over the comment that shows the sentence.
    const before = /[^\s\p{L}\p{N}]*$/u.exec(text.slice(0, held[best.from].start))![0].length;
    const after = /^[^\s\p{L}\p{N}]*/u.exec(text.slice(held[best.end - 1].end))![0].length;
    return text.slice(held[best.from].start - before, held[best.end - 1].end + after);
}
