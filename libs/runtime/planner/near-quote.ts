// A model asked to copy a sentence slips on its joining words: on a text in two languages it writes one of them in the other
// ("card Brendi in Minhas" as "card Brendi em Minhas", twice in a row on the same sentence), drops an article or loses the
// emphasis marks. What counts is the author's sentence, so the span the quote stands for is found and that span is kept.
// Every other word must be the author's, in the author's order: "refused" copied as "accepted" is another statement, and so
// is a number, a negation or a word left out, or "<=" copied as ">=".

/** Fewer words than this, articles apart, say too little to stand for a sentence they do not match letter by letter. */
const MIN_WORDS = 5;

const ARTICLES = new Set('the a an o os um uma el la los las le les'.split(' '));
/** The joining words that read as one across the languages a text mixes. Portuguese "no" (in the) is left out: in English it denies. */
const SAME: ReadonlyMap<string, string> = new Map(
    Object.entries({ in: 'on at em na nas nos num numa en', of: 'de da do das dos del du des', and: 'e y et', with: 'com con avec', to: 'para pra' }).flatMap(([one, others]) =>
        others.split(' ').map((other): [string, string] => [other, one]),
    ),
);

interface Word {
    /** The word as it is compared: lower case, a joining word as its one form. */
    text: string;
    start: number;
    end: number;
}

/** Words, and the signs that say something: a comparison, an amount's currency, percent or sign. A table's bar says nothing. */
const wordsOf = (text: string): Word[] =>
    [...text.matchAll(/[\p{L}\p{N}]+|(?!\|)[\p{Sm}\p{Sc}%]|!(?==)|[-−](?=\d)/gu)].map((m) => {
        const word = m[0].toLowerCase();
        return { text: SAME.get(word) ?? word, start: m.index, end: m.index + m[0].length };
    });
const isArticle = (word: Word | undefined) => !!word && ARTICLES.has(word.text);

/**
 * The span of `text` that `quote` copies with nothing but articles, joining words, punctuation and case changed; undefined
 * when there is none. The first one, when the text says it twice.
 */
export function nearQuoteOf(quote: string, text: string): string | undefined {
    const quoted = wordsOf(quote);
    const asked = quoted.filter((w) => !isArticle(w));
    if (asked.length < MIN_WORDS) return undefined;
    const all = wordsOf(text);
    const held = all.filter((w) => !isArticle(w));
    const at = held.findIndex((_, i) => asked.every((word, k) => held[i + k]?.text === word.text));
    if (at < 0) return undefined;
    const last = held[at + asked.length - 1];
    let first = held[at];
    const before = all[all.indexOf(first) - 1];
    if (isArticle(quoted[0]) && isArticle(before)) first = before;
    // With the marks that touch it: half of a pair of asterisks would spill over the comment that shows the sentence.
    const lead = /[^\s\p{L}\p{N}]*$/u.exec(text.slice(0, first.start))![0].length;
    const tail = /^[^\s\p{L}\p{N}]*/u.exec(text.slice(last.end))![0].length;
    return text.slice(first.start - lead, last.end + tail);
}

/** A negation, with at most the small words that may stand between it and what it denies, right where the text is cut. */
const DENIED = /(?:^|[^\p{L}\p{N}])(?:not|never|cannot|without|no\s+longer|\p{L}*n['’]t|n[ãa]o|nunca|jamais|sem)(?:[\s*_`"'“”]+(?:be|to|again|longer|more|mais|the|an?|o|os|as|um|uma))*[\s*_`"'“”]*$/iu;

/** The most characters before a span where the negation right before it may start. */
const DENIED_REACH = 60;

/** A word that may deny what comes later in its sentence: "We don't want to ...", "No endpoint should ...", "Out of scope: ...". */
const DENIAL = /(?:^|[^\p{L}\p{N}])(?:not|never|cannot|no|none|nobody|nothing|neither|nor|\p{L}*n['’]t|out\s+of\s+scope|n[ãa]o|nunca|jamais|nenhum\p{L}*|nem|fora\s+d[eo]\s+escopo)(?![\p{L}\p{N}])/iu;

/**
 * Where one sentence ends and the next starts, in a text whose white space is one space each: after its closing mark, at a
 * semicolon before a space, a table's bar, or where a list's next item or a heading starts.
 */
const SENTENCE_END = /[.!?](?:[*_`"'”’)\]]*)(?=\s|$)|;(?=\s|$)|\||\s(?=(?:[-*•+]|\d{1,2}[.)]|#{1,6})\s)/gu;

/** Where each sentence of the text starts, and the end of the text. */
const sentenceStarts = (text: string): number[] => [0, ...[...text.matchAll(SENTENCE_END)].map((m) => m.index + m[0].length), text.length];

/** One place the text holds a span, with the sentence around it: from where the span's first sentence starts to where its last one ends. */
interface Held {
    from: number;
    to: number;
    denied: boolean;
}

/** The first place that holds this span with nothing in its sentence denying it before, else the first place. One pass over the text. */
function heldAt(span: string, text: string): Held | undefined {
    if (!span) return undefined;
    const starts = sentenceStarts(text);
    let first: Held | undefined;
    // The sentence the walk is in, and where its first denial ends: every later place of that sentence is denied too.
    let [i, read, denial] = [0, -1, Infinity];
    for (let at = text.indexOf(span); at >= 0; at = text.indexOf(span, at + span.length)) {
        while (i + 2 < starts.length && starts[i + 1] <= at) i++;
        if (read !== i) {
            const found = DENIAL.exec(text.slice(starts[i], starts[i + 1]));
            [read, denial] = [i, found ? starts[i] + found.index + found[0].length : Infinity];
        }
        const denied = denial <= at || DENIED.test(text.slice(Math.max(starts[i], at - DENIED_REACH), at));
        if (denied && first) continue;
        let last = i + 1;
        // A quote that brings its own closing mark ends there.
        while (last < starts.length - 1 && starts[last] < at + span.length) last++;
        const held = { from: starts[i], to: starts[last], denied };
        if (!denied) return held;
        first = held;
    }
    return first;
}

/** Whether everywhere `text` holds this span its sentence denies it before: "allow it" cut out of "Never allow it", or of "We don't want to allow it", says the opposite. */
export const isDeniedBefore = (span: string, text: string): boolean => heldAt(span, text)?.denied ?? false;

/** The whole sentence a span is in, as a person reads it: the first one that does not deny it, else the first; the span when the text does not hold it. */
export function sentenceOf(span: string, text: string): string {
    const held = heldAt(span, text);
    if (!held) return span;
    return text.slice(held.from, held.to).replace(/\s*[;|]$/, '').replace(/^\s*(?:(?:[-*•+]|\d{1,2}[.)]|#{1,6})\s+)?/, '').trimEnd();
}
