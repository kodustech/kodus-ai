/** A text read as JSON: the value, or that it is not JSON (a response body, a request body). One parse for every caller. */
export function parsedJson(text: string | undefined): { ok: true; value: unknown } | { ok: false } {
    if (text === undefined) return { ok: false };
    try {
        return { ok: true, value: JSON.parse(text) };
    } catch (error) {
        // Not JSON is the only failure JSON.parse of a string has; anything else is a bug and is not hidden.
        if (error instanceof SyntaxError) return { ok: false };
        throw error;
    }
}
