import type { AnsweredChange, ProposedChange } from './chat-channels.types';

/** How a platform draws the text of a card. */
export interface CardStyle {
    /** What fits beside its title and buttons. */
    limit: number;
    /** Keeps the platform from reading a value as anything but text. */
    value?(text: string): string;
}

/** The beginning of a text that is too long. */
export const cut = (text: string, limit: number): string =>
    text.length <= limit ? text : `${text.slice(0, limit - 1).trimEnd()}…`;

/** A reply in as many messages as it needs, cut between lines when it can. */
export function splitMessage(text: string, limit: number): string[] {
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

/** What a chat shows as written: no formatting, link or mention in it. */
const PLAIN = /^[\p{L}\p{N} \n./:,·_-]*$/u;
const FORMATS = /\b_|_\b|:\/\/|^\s*(-|\d+\.) |\n /m;

const same = (text: string) => text;

/**
 * Whether the chat shows it as written. Values come from people and from the
 * model: what could be drawn as something else goes in a code block.
 */
const isPlain = (text: string) => PLAIN.test(text) && !FORMATS.test(text);

const itemOf = (
    { title, text }: ProposedChange,
    showsTitle: boolean,
    { value = same }: CardStyle,
) => {
    const shown =
        !text || isPlain(text)
            ? text
            : `\`\`\`\n${value(text.replaceAll('```', "'''"))}\n\`\`\``;
    return [showsTitle ? `**${title}**` : '', shown].filter(Boolean).join('\n');
};

/** The changes of a card in words, saying so when they do not fit whole. */
export function proposalText(
    changes: ProposedChange[],
    style: CardStyle,
): string {
    const showsTitles = new Set(changes.map((c) => c.title)).size > 1;
    const whole = changes
        .map((change) => itemOf(change, showsTitles, style))
        .filter(Boolean)
        .join('\n');
    const [only] = changes;
    if (changes.length > 1 || whole.length <= style.limit) return whole;

    const shown = (length: number) => {
        const text = only.text.slice(0, length);
        const hidden = only.text.length - length;
        return `${itemOf({ ...only, text }, false, style)}\n${hidden} more characters are not shown here.`;
    };
    // What the platform draws can be longer than what was written.
    let length = Math.min(only.text.length, style.limit);
    while (length > 0 && shown(length).length > style.limit) {
        length = Math.floor(length * 0.95);
    }
    return shown(length);
}

/** One card for all of them when they fit; otherwise a card for each. */
export function cardsOf(
    changes: ProposedChange[],
    style: CardStyle,
): ProposedChange[][] {
    return proposalText(changes, style).length <= style.limit
        ? [changes]
        : changes.map((change) => [change]);
}

/** How the changes of a card ended, in place of its buttons. */
export function outcomeText(
    changes: AnsweredChange[],
    by: string,
    { value = same }: CardStyle,
): string {
    const lines = changes.map(({ outcome, text, title }) => {
        const inLine = text && isPlain(text) && !text.includes('\n');
        return value(`${outcome} ${inLine ? text : title}`);
    });
    return [...lines, `Answered by ${value(by)}.`].join('\n');
}
