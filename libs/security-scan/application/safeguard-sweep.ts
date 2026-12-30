import type { SandboxInstance } from '@libs/sandbox/domain/contracts/sandbox.provider';
import { shSingleQuote } from '@libs/code-review/infrastructure/adapters/services/shell-quote';
import { isDeepScanDeniedPath } from '../domain/data-manifest';
import {
    GRANT_SEARCH,
    grantRisks,
    live,
    missingSafeguards,
    SAFEGUARD_SEARCHES,
    type SafeguardRisk,
    type SafeguardRows,
    type SafeguardSearch,
    type SearchRow,
} from '../domain/app-safeguards';

const MAX_ROWS = 200;
const MAX_GRANT_LINES = 2000;
const MAX_RISKS = 50;
const END = 'kodus-search-end:';
/** Text about the code, and lists of packages: neither protects anything. */
const NOT_CODE = [
    '!**/.git/**',
    '!**/.env*',
    '!**/node_modules/**',
    '!**/vendor/**',
    '!**/dist/**',
    '!*.md',
    '!*.mdx',
    '!*.lock',
    '!*-lock.*',
    '!package.json',
    '!*.min.*',
    '!*.map',
];

export type SafeguardSweep = {
    risks: SafeguardRisk[];
    /** The sign-in limit was found here, maybe for an app in another repository. */
    attemptLimit?: true;
    /** A search stopped early: what is missing is not known. */
    incomplete?: true;
};

const search = (pattern: string, flags: string, max: number, id: string) =>
    // A clone holds what is tracked, so an ignore rule or a dot hides nothing.
    // `--no-unicode`: the words are ASCII, and Unicode case folding took one
    // search of a large repository from half a second to half a minute.
    `( rg --no-messages --no-unicode --hidden --no-ignore --sort path --max-filesize 1M --max-columns 2000 --with-filename -n --no-heading -i ${flags} ` +
    NOT_CODE.map((g) => '--glob ' + shSingleQuote(g)).join(' ') +
    ` -e ${shSingleQuote(pattern)} -- . ; echo "${END}${id}:$?" ) | head -n ${max}`;

/**
 * Searches the checkout for what protects a sign-in, a stored chat and a
 * database role. Reads only: places come back, and of a grant the statement
 * up to the role's name, which the parser drops after reading it.
 */
export async function sweepSafeguards(
    sandbox: Pick<SandboxInstance, 'run' | 'repoDir'>,
    signal?: AbortSignal,
): Promise<SafeguardSweep> {
    const ids = Object.keys(SAFEGUARD_SEARCHES) as SafeguardSearch[];
    const run = (command: string) =>
        sandbox
            .run(`cd ${shSingleQuote(sandbox.repoDir)} && ${command}`, {
                timeoutMs: 20_000,
                signal,
            })
            .then((r) => r.stdout.split('\n').filter(Boolean))
            .catch(() => undefined);
    const [grants, ...found] = await Promise.all([
        run(search(GRANT_SEARCH, '-U -o', MAX_GRANT_LINES, 'grants')),
        ...ids.map((id) =>
            // The path and line are enough: `-r` keeps the text out.
            run(
                search(
                    SAFEGUARD_SEARCHES[id],
                    "-o -r '' --max-count 1",
                    MAX_ROWS,
                    id,
                ),
            ),
        ),
    ]);
    signal?.throwIfAborted();
    let incomplete = false;
    /** The rows of a search, and whether it read everything it was given. */
    const rowsOf = (lines: string[] | undefined, max: number) => {
        const last = lines?.at(-1);
        const code = last?.startsWith(END) ? last.split(':').pop() : undefined;
        // Cut by `head`: what came is good, what did not is not known.
        const full = !!lines && lines.length >= max;
        if (!lines || (!full && code !== '0' && code !== '1')) {
            incomplete = true;
            return undefined;
        }
        const read = lines
            .filter((l) => !l.startsWith(END))
            .map((l) => /^(?:\.\/)?(.{1,300}?):(\d{1,7}):(.*)$/.exec(l))
            .filter((m): m is RegExpExecArray => !!m)
            .map((m) => ({ path: m[1], line: Number(m[2]), text: m[3] }))
            .filter((r) => !isDeepScanDeniedPath(r.path));
        return { read, full };
    };
    const rows: SafeguardRows = {};
    ids.forEach((id, i) => {
        const result = rowsOf(found[i], MAX_ROWS);
        if (!result) return;
        const places = live(
            result.read.map(({ path, line }): SearchRow => ({ path, line })),
        );
        // One live place answers the search; none in a cut list answers nothing.
        if (places.length || !result.full) rows[id] = places;
        else incomplete = true;
    });
    // A statement over several lines comes back as one row per line.
    const statements: (SearchRow & { text: string })[] = [];
    const granted = rowsOf(grants, MAX_GRANT_LINES);
    if (granted?.full) incomplete = true;
    let commented = false;
    for (const row of granted?.read ?? []) {
        commented ||= row.text.startsWith('/*');
        if (commented) {
            commented = !row.text.includes('*/');
            continue;
        }
        if (/^\s*(?:GRANT|REVOKE)\b/i.test(row.text)) statements.push(row);
        else if (statements.at(-1)?.path === row.path)
            statements.at(-1)!.text += ' ' + row.text;
    }
    return {
        risks: [
            ...missingSafeguards(rows),
            ...grantRisks(live(statements)),
        ].slice(0, MAX_RISKS),
        ...(rows.limit?.length ? { attemptLimit: true as const } : {}),
        ...(incomplete ? { incomplete: true as const } : {}),
    };
}
