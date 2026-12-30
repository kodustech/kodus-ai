/**
 * A description, one sentence or line per part, punctuation as written. A
 * sentence ends at `.`, `;`, `!` or `?` before a space, outside double quotes;
 * the number of a list item ("1. ") ends none. Code and tables stay whole.
 */
export function descriptionParts(text: string): string[] {
    if (/```|^\s*\|/m.test(text)) return [text];
    return text.split("\n").flatMap((line) => {
        const parts: string[] = [];
        let start = 0;
        let quoted = false;
        const number = /^\s*\d+\.\s/.exec(line)?.[0].length ?? 0;
        for (let i = 0; i < line.length; i++) {
            if (line[i] === '"') quoted = !quoted;
            // The number is before the first sentence, never one of its own.
            if (i < number || quoted || !".;!?".includes(line[i])) continue;
            if (i + 1 < line.length && !/\s/.test(line[i + 1])) continue;
            parts.push(line.slice(start, i + 1).trim());
            start = i + 1;
        }
        return [...parts, line.slice(start).trim()].filter(Boolean);
    });
}
