import { enclosingSymbol } from './enclosing-symbol';
import { isSkippedPath } from './surface/collect-surface';

/**
 * The repository file a lens finding is about, as the listing spells it, or
 * why it is not kept. Checked in code because the prompt already asks for a
 * real, non-test file and the model does not always comply: a path no
 * tracked file matches was invented, and a test, fixture or vendored file is
 * outside what the map gave the lens to audit. A path carrying the sandbox's
 * checkout prefix is matched by its tail.
 */
export function admitFindingPath(
    path: string | undefined,
    files: ReadonlySet<string>,
): { file: string } | { rejected: 'missing' | 'not_app_code' } {
    const spelled = (path ?? '').trim().replace(/\\/g, '/');
    // Only an absolute path can carry the checkout's prefix; a relative one
    // the listing does not hold is wrong, not prefixed (`api/views.py` is
    // not the root `views.py`).
    const absolute = spelled.startsWith('/');
    const p = spelled.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    let file = files.has(p) ? p : null;
    if (!file && p && absolute) {
        for (const f of files) {
            if (p.endsWith(`/${f}`) && (!file || f.length > file.length)) {
                file = f;
            }
        }
    }
    if (!file) return { rejected: 'missing' };
    if (isSkippedPath(file)) return { rejected: 'not_app_code' };
    return { file };
}

/**
 * The listing's spelling of a path an attack path step names, or nothing.
 * An exact listing match; else the one file whose path ends with the step's
 * (`cmd/egress/main.go` for `apps/runtime-cell/cmd/egress/main.go`), a
 * relative path too; else, for an absolute path, the longest file it ends
 * with. Zero or two or more candidates is nothing: a guess would point a
 * reader at the wrong file.
 */
export function resolveStepPath(
    path: string | undefined,
    files: ReadonlySet<string>,
): string | undefined {
    const spelled = (path ?? '').trim().replace(/\\/g, '/');
    const p = spelled.replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
    if (!p) return undefined;
    if (files.has(p)) return p;
    const tail: string[] = [];
    let prefixed: string | undefined;
    for (const f of files) {
        if (f.endsWith(`/${p}`)) {
            tail.push(f);
            if (tail.length > 1 && !spelled.startsWith('/')) return undefined;
        } else if (
            spelled.startsWith('/') &&
            p.endsWith(`/${f}`) &&
            (!prefixed || f.length > prefixed.length)
        ) {
            prefixed = f;
        }
    }
    if (spelled.startsWith('/') && prefixed) return prefixed;
    return tail.length === 1 ? tail[0] : undefined;
}

export type StepLocation = 'exact' | 'near' | 'unlocated';

/** Lines either side of the cited one that still count as the same place. */
export const NEAR_LINES = 8;

const STOP = new Set(['true', 'false', 'null', 'none', 'this', 'that', 'with']);

/**
 * The code-like words of a step's note: backticked, called (`name(`),
 * qualified (`a.b`), snake_case, camelCase or holding a digit, and route
 * fragments (`/npm/`). Plain prose words are not identifiers.
 */
export function noteIdentifiers(note: string): string[] {
    const out = new Set<string>();
    const add = (s: string) => {
        if (s.length >= 3 && !STOP.has(s.toLowerCase())) out.add(s);
    };
    for (const m of note.matchAll(/`([^`\n]{3,80})`/g)) add(m[1].trim());
    for (const m of note.matchAll(
        /[A-Za-z_][A-Za-z0-9_]*(?:\.[A-Za-z_][A-Za-z0-9_]*)*/g,
    )) {
        const w = m[0];
        const after = note[m.index + w.length];
        const codeLike =
            after === '(' ||
            w.includes('.') ||
            w.includes('_') ||
            /[a-z][A-Z]/.test(w) ||
            /^[A-Z][a-z]+[A-Z]/.test(w) ||
            /\d/.test(w) ||
            (/^[A-Z]{3,}$/.test(w) && w.length >= 4);
        if (!codeLike) continue;
        add(w);
        // `io.ReadAll`, `o.tokens[name]`: the last part is what the line shows.
        const last = w.split('.').pop() ?? '';
        if (last !== w && last.length >= 4) add(last);
    }
    for (const m of note.matchAll(/\/[a-z0-9][a-z0-9._-]{1,30}\/?/gi)) {
        add(m[0].replace(/\/$/, ''));
    }
    return [...out];
}

/**
 * Where each step of an attack path really is. Label only: a step is
 * `exact` when a code-like word of its note is on the cited line, `near`
 * when one is within NEAR_LINES lines of it, `unlocated` when none is or the
 * file cannot be read. It never drops a finding or a step.
 */
export function checkSteps(
    steps: readonly { file: string; line: number; note: string }[],
    readFile: (file: string) => string | undefined,
): StepLocation[] {
    const cache = new Map<string, string[] | undefined>();
    const linesOf = (file: string) => {
        if (!cache.has(file)) {
            const text = readFile(file);
            cache.set(file, text === undefined ? undefined : text.split('\n'));
        }
        return cache.get(file);
    };
    return steps.map((step) => {
        const lines = linesOf(step.file);
        if (!lines) return 'unlocated';
        const ids = noteIdentifiers(step.note);
        if (!ids.length) return 'unlocated';
        const has = (n: number) => {
            const text = lines[n - 1];
            return text !== undefined && ids.some((id) => text.includes(id));
        };
        if (has(step.line)) return 'exact';
        for (let d = 1; d <= NEAR_LINES; d++)
            if (has(step.line - d) || has(step.line + d)) return 'near';
        // The note names the function the line is in: right function, the
        // line is only approximate.
        const symbol = enclosingSymbol(lines.join('\n'), step.line);
        const bare = symbol?.split(/[.:]/).pop();
        return bare && ids.some((id) => id === bare || id.endsWith(`.${bare}`))
            ? 'near'
            : 'unlocated';
    });
}
