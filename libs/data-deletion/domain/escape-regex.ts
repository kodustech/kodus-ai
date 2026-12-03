/**
 * Escapes `text` to match itself literally, in a JavaScript, MongoDB or
 * Postgres (`~*`, `regexp_replace`) regular expression.
 */
export function escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
