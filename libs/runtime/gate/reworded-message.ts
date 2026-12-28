import { parsedJson } from '@libs/runtime/contracts/json-text';
import { type IntentAssertion, KODY_SUMMARY_SOURCE, type StatedIntent } from '@libs/runtime/contracts/probe-assertions';
import type { Probe } from '@libs/runtime/probe/probe.schema';

import type { GateStep } from './gate';

// A message the PR rewords as its own text says (docs/runtime/intent-oracle.md "includes", kr-shop #59): one
// sentence quotes the words main answers and the words the PR answers. An `includes` alone explains no field;
// here both sides are read whole, so nothing the sentence does not quote is let through.

/** One rewording a sentence states, and the values a variable of the new message may take: those the request sent. */
export interface Rewording {
    from: string[];
    to: string;
    values: string[];
}

/** Values of one request a variable of the message is tried against. */
const MAX_VALUES = 64;

const QUOTED = /`([^`]+)`|"([^"]+)"|“([^”]+)”/g;
/** A variable of a message as the text writes it: `<id>`, `{id}`, `{{id}}`, `${id}`. */
const VARIABLE = /<[^<>]+>|\$?\{\{?[^{}]+\}?\}/g;

/** Words between a replacement and the old message's quote: "instead of the message `x`". */
const FILLER = String.raw`(?:\s+(?:the|an?|old|previous|error|message|text|o|a|os|as|um|uma|el|la|le|der|die|das|mensagem|erro|texto|antig[oa]))*\s*:?\s*$`;
/** What right after the new message's quote says the next quote is the one it replaces (nothing else in between: another clause is another message). Another language reads as no replacement: the finding stays. */
const BEFORE_OLD = new RegExp(
    String.raw`^[\s,]*(?:(?:instead of|rather than|in place of|no longer|replac(?:es|ed|ing)|previously|formerly|used to (?:be|say|answer|return)|em vez de|em vez do|em vez da|ao inv[eé]s d[eoa]|no lugar d[eoa]|em lugar d[eoa]|substitui(?:ndo)?|en lugar de|en vez de|au lieu de|statt|anstelle von)|\((?:was|era|antes))${FILLER}`,
    'iu',
);
/** What right between two quotes says the first became the second. */
const BECOMES =
    /^\s*(?:→|⟶|-+>|=+>|(?:is|are) now|now (?:is|says|reads|answers)|becomes?|became|(?:(?:is|was|were|has been) )?(?:changed|renamed|reworded) to|(?:is|was|were|has been) replaced (?:by|with)|(?:agora (?:é|diz|responde)|virou|vira|passa a ser|passou a ser|foi (?:trocad[oa]|substitu[ií]d[oa]|alterad[oa]) (?:por|para|pel[oa]))|ahora es)\s*(?:the\s+)?$/iu;
const FROM = /(?:\bfrom|\bde|\b(?:change[sd]?|rename[sd]?|reword(?:s|ed)?|replace[sd]?|troca|trocou|muda|mudou|altera|alterou|substitui|substituiu))\s+(?:(?:the|a|o)\s+)?(?:(?:error|message|text|erro|mensagem|texto)\s+)?$/iu;
const TO = /^\s*(?:to|with|by|para|por|a)\s*$/iu;

/** The scalars the request carries: its path's segments, its query and its JSON body. */
function requestValuesOf(probe: Probe): string[] {
    if (probe.spec.kind !== 'http') return [];
    const [route, query] = probe.spec.path.split('?');
    const out = new Set<string>([...route.split('/'), ...new URLSearchParams(query ?? '').values()]);
    const body = parsedJson(probe.spec.body);
    const left: unknown[] = body.ok ? [body.value] : [];
    while (left.length && out.size < MAX_VALUES) {
        const v = left.pop();
        if (v !== null && typeof v === 'object') left.push(...Object.values(v));
        else if (v !== null && v !== undefined) out.add(String(v));
    }
    return [...out].filter(Boolean).slice(0, MAX_VALUES);
}

/** The quoted texts the sentence says the message at `to` replaces: two quotes side by side are two messages, not a replacement. */
function replacedBy(quote: string, to: string): string[] {
    const quotes = [...quote.matchAll(QUOTED)].map((m) => ({ text: m[1] ?? m[2] ?? m[3], start: m.index, end: m.index + m[0].length }));
    return quotes.flatMap((q, i) => {
        if (q.text !== to) return [];
        const [last, next] = [quotes[i - 1], quotes[i + 1]];
        const out: string[] = [];
        if (last) {
            const between = quote.slice(last.end, q.start);
            const before = quote.slice(quotes[i - 2]?.end ?? 0, last.start);
            if (BECOMES.test(between) || (TO.test(between) && FROM.test(before))) out.push(last.text);
        }
        if (next && BEFORE_OLD.test(quote.slice(q.end, next.start))) out.push(next.text);
        return out;
    });
}

/**
 * The rewordings a sentence states for one request: the quoted message the author asserted (`includes`, the whole
 * message or a part of it) is the new one, and the quoted text the sentence says it replaces is what main may answer.
 * None when the sentence states no replacement of it, when the assertion fits several quotes, or when it is Kody's own
 * summary, which explains nothing. A quoted value the sentence's own request sends is an example, never a message.
 */
export function rewordingsOf(intent: StatedIntent, assertions: readonly IntentAssertion[], own: Probe, request: Probe): Rewording[] {
    if (intent.source === KODY_SUMMARY_SOURCE) return [];
    const quoted = [...new Set([...intent.quote.matchAll(QUOTED)].map((m) => m[1] ?? m[2] ?? m[3]))];
    const sent = new Set(requestValuesOf(own));
    return assertions.flatMap((a) => {
        if (a.kind !== 'includes') return [];
        const to = quoted.filter((q) => q.includes(a.value));
        const from = to.length === 1 ? replacedBy(intent.quote, to[0]).filter((q) => q !== to[0] && !sent.has(q)) : [];
        return from.length ? [{ from, to: to[0], values: requestValuesOf(request) }] : [];
    });
}

/** Whether a text is the message whole, each variable one of the values (no pattern is compiled from the PR's text). */
function isMessage(text: string, message: string, values: readonly string[]): boolean {
    const literals = message.split(VARIABLE);
    // A message that is only a variable names no words: any value of the request would be it.
    if (!literals.some((l) => /\p{L}/u.test(l))) return false;
    let ends = new Set(text.startsWith(literals[0]) ? [literals[0].length] : []);
    for (const literal of literals.slice(1)) {
        const next = new Set<number>();
        for (const at of ends) for (const v of values) if (text.startsWith(v + literal, at)) next.add(at + v.length + literal.length);
        ends = next;
    }
    return ends.has(text.length);
}

/** Whether a field is a message one of the rewordings explains: main's words on every base round, the new ones on every PR round. */
export function isReworded(field: string, rewordings: readonly Rewording[], base: readonly GateStep[], pr: readonly GateStep[]): boolean {
    if (!(field === 'json' || field.startsWith('json.')) || !base.length || !pr.length) return false;
    const every = (steps: readonly GateStep[], holds: (text: string) => boolean) =>
        steps.every((s) => {
            const v = parsedJson(s.fields[field]);
            return v.ok && typeof v.value === 'string' && holds(v.value);
        });
    return rewordings.some((r) => every(base, (text) => r.from.includes(text)) && every(pr, (text) => isMessage(text, r.to, r.values)));
}
