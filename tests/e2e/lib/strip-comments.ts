/**
 * TypeScript/JavaScript source with `//` and `/* *\/` comments removed. Tests
 * that read source to find what code does must not count a name that only
 * appears in a comment. String and template literals are kept, or emptied
 * (quotes kept) with `blankStrings`, for checks that look at code alone.
 */
export function stripComments(
    src: string,
    { blankStrings = false }: { blankStrings?: boolean } = {},
): string {
    let out = "";
    let i = 0;
    let quote: string | null = null;
    while (i < src.length) {
        const c = src[i];
        const next = src[i + 1];
        if (quote) {
            if (c === "\\") {
                if (!blankStrings) out += c + (next ?? "");
                i += 2;
                continue;
            }
            if (c === quote) {
                quote = null;
                out += c;
            } else if (!blankStrings) {
                out += c;
            }
            i++;
            continue;
        }
        if (c === '"' || c === "'" || c === "`") {
            quote = c;
            out += c;
            i++;
            continue;
        }
        if (c === "/" && next === "/") {
            while (i < src.length && src[i] !== "\n") i++;
            continue;
        }
        if (c === "/" && next === "*") {
            const end = src.indexOf("*/", i + 2);
            i = end === -1 ? src.length : end + 2;
            out += " ";
            continue;
        }
        out += c;
        i++;
    }
    return out;
}
