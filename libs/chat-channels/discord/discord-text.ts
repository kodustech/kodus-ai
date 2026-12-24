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

/** The call a change makes, saying so when it does not fit whole. */
export function proposalDetail(detail: string): string {
    const shown = detail.slice(0, DETAIL_LIMIT).replaceAll('```', "'''");
    const hidden = detail.length - DETAIL_LIMIT;
    return (
        `\`\`\`\n${shown}\n\`\`\`` +
        (hidden > 0 ? `\n${hidden} more characters are not shown here.` : '')
    );
}
