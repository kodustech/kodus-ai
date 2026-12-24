import type { AnsweredChange, ProposedChange } from '../chat-channels.types';

/** Discord refuses a message above 2000 characters. */
const MESSAGE_LIMIT = 1900;
/** What fits in a card beside its title and buttons. */
const DETAIL_LIMIT = 3000;

/** A reply in as many messages as it needs, cut between lines when it can. */
export function splitMessage(text: string, limit = MESSAGE_LIMIT): string[] {
    const parts: string[] = [];
    let rest = text.trim();
    // A code block cut in two is closed in one part and opened in the next.
    let fence = '';
    while (fence.length + rest.length > limit) {
        const room = limit - fence.length - '\n```'.length;
        const line = rest.lastIndexOf('\n', room);
        const space = rest.lastIndexOf(' ', room);
        const cut = line > room / 2 ? line : space > room / 2 ? space : room;
        const part = fence + rest.slice(0, cut);
        const open = openFence(part);
        parts.push(open ? `${part}\n\`\`\`` : part);
        fence = open ? `${open}\n` : '';
        rest = rest.slice(cut).replace(/^\s?\n?/, '');
    }
    if (rest) parts.push(fence + rest);
    return parts;
}

/** The opening line of a code block the text leaves open. */
function openFence(text: string): string | undefined {
    const fences = text.match(/^```.*$/gm) ?? [];
    return fences.length % 2 ? fences.at(-1) : undefined;
}

/** What Discord would show as written: no formatting, link or mention in it. */
const PLAIN = /^[\p{L}\p{N} \n./:,·_-]*$/u;
const FORMATS = /\b_|_\b|:\/\/|^\s*(-|\d+\.) |\n /m;

/**
 * Whether Discord shows it as written. Values come from people and from the
 * model: what could be drawn as something else goes in a code block.
 */
const isPlain = (text: string) => PLAIN.test(text) && !FORMATS.test(text);

const itemOf = ({ title, text }: ProposedChange, showsTitle: boolean) => {
    const shown =
        !text || isPlain(text)
            ? text
            : `\`\`\`\n${text.replaceAll('```', "'''")}\n\`\`\``;
    return [showsTitle ? `**${title}**` : '', shown].filter(Boolean).join('\n');
};

/** The changes of a card in words, saying so when they do not fit whole. */
export function proposalText(changes: ProposedChange[]): string {
    const showsTitles = new Set(changes.map((c) => c.title)).size > 1;
    const [only] = changes;
    if (changes.length === 1 && only.text.length > DETAIL_LIMIT) {
        const hidden = only.text.length - DETAIL_LIMIT;
        const text = only.text.slice(0, DETAIL_LIMIT);
        return `${itemOf({ ...only, text }, false)}\n${hidden} more characters are not shown here.`;
    }
    return changes
        .map((c) => itemOf(c, showsTitles))
        .filter(Boolean)
        .join('\n');
}

/** One card for all of them when they fit; otherwise a card for each. */
export function cardsOf(changes: ProposedChange[]): ProposedChange[][] {
    return proposalText(changes).length <= DETAIL_LIMIT
        ? [changes]
        : changes.map((change) => [change]);
}

/** How the changes of a card ended, in place of its buttons. */
export function outcomeText(changes: AnsweredChange[], by: string): string {
    const lines = changes.map(({ outcome, text, title }) => {
        const inLine = text && isPlain(text) && !text.includes('\n');
        return `${outcome} ${inLine ? text : title}`;
    });
    return [...lines, `Answered by ${by}.`].join('\n');
}
