import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';

/** Files kept per scan: a repository with more is not an audit target anyway. */
export const GENERATED_MAX = 5000;
/** The lines of a file's head that may carry the generated-code mark. */
const HEAD_LINES = 5;
const MARK = '(@generated|DO NOT EDIT)';

/**
 * A comment line (`//`, `#`, `/*`, a block's `*`, `--`, `<!--`) that carries
 * the mark generators write: `@generated`, `DO NOT EDIT`, `Code generated
 * ... DO NOT EDIT.`. Prose that merely says "generated" is not the mark, and
 * neither is a mark outside the head of the file.
 */
export function isGeneratedMark(line: string): boolean {
    return (
        /^\s*(?:\/\/|\/\*|\*|#|--|<!--)/.test(line) &&
        /@generated|DO NOT EDIT/.test(line)
    );
}

/**
 * One ripgrep run over the checkout that prints the first mark of each file
 * with its line number; only a mark in the first lines counts (see
 * generatedFromRows). Bounded and read-only: nothing is executed.
 */
export function generatedFilesCommand(repoDir: string): string {
    return (
        'rg --no-ignore --hidden --glob ' +
        shSingleQuote('!.git') +
        ' --glob ' +
        shSingleQuote('!**/node_modules/**') +
        ' --max-filesize 1M --max-columns 300 --with-filename -n --no-heading --max-count 1 --no-messages -e ' +
        shSingleQuote(MARK) +
        ' -- ' +
        shSingleQuote(repoDir) +
        ` | head -n ${GENERATED_MAX * 4}`
    );
}

/**
 * The files whose first lines hold the generated mark, from the rows of
 * generatedFilesCommand, spelled relative to the checkout.
 */
export function generatedFromRows(
    stdout: string,
    repoDir: string,
): Set<string> {
    const root = repoDir.replace(/\/+$/, '') + '/';
    const out = new Set<string>();
    for (const row of stdout.split('\n')) {
        const m = /^(.{1,400}?):(\d{1,7}):(.*)$/.exec(row);
        if (!m || Number(m[2]) > HEAD_LINES || !isGeneratedMark(m[3])) continue;
        out.add(m[1].startsWith(root) ? m[1].slice(root.length) : m[1]);
        if (out.size >= GENERATED_MAX) break;
    }
    return out;
}
