import { z } from 'zod';
import {
    ADVISORY_ID,
    advisoryDetail,
    fixFor,
    packageKey,
} from './advisory-details';
import { GITHUB_ACTIONS } from './lockfiles';

/**
 * One GitHub Action a workflow uses, with the version its line says.
 * `4.1.7` is a release; `4` and `4.1` are moving tags, which stand for the
 * newest release of that line.
 */
export type ActionUse = {
    /** owner/repository, whatever folder of it the line names. */
    name: string;
    version: string;
    path: string;
    line: number;
};

export const MAX_ACTION_USES = 500;
const USES = /^\s*(?:-\s+)?uses\s*:\s*(['"]?)([^\s'"#]+)\1\s*(?:#\s*(.*))?$/;
const TARGET = /^([\w.-]{1,100}\/[\w.-]{1,100})(?:\/[\w./-]+)?@(.+)$/;
const SHA = /^[0-9a-f]{40}$/i;
const TAG = /^v?(\d{1,9}(?:\.\d{1,9}){0,2})$/;
const RELEASE = /^v?(\d{1,9}\.\d{1,9}\.\d{1,9})$/;

/**
 * The actions a workflow or a local action file uses. A commit is read by the
 * release its comment names (`@<sha> # v4.1.7`, as Dependabot writes it); a
 * branch, a bare commit or any other tag says no version. Those, and the
 * repository owner's own actions, are only counted: they are never looked up.
 */
export function workflowActions(
    path: string,
    body: string,
    owner?: string,
): { actions: ActionUse[]; unchecked: string[] } {
    const actions: ActionUse[] = [];
    const unchecked = new Set<string>();
    const rows = body.split('\n');
    // The text of a block scalar (a `run: |` script) is not a step.
    let block = -1;
    for (let i = 0; i < rows.length; i++) {
        const row = rows[i].replace(/\r$/, '');
        const indent = row.length - row.trimStart().replace(/^-\s+/, '').length;
        if (block >= 0) {
            if (!row.trim() || indent > block) continue;
            block = -1;
        }
        if (/:\s*[|>][-+0-9]*\s*(#.*)?$/.test(row)) {
            block = indent;
            continue;
        }
        const used = USES.exec(row);
        const target = used && TARGET.exec(used[2]);
        if (!target || used[2].startsWith('./')) continue;
        const [, name, ref] = target;
        const version = SHA.test(ref)
            ? RELEASE.exec(used[3]?.trim().split(/\s+/)[0] ?? '')?.[1]
            : TAG.exec(ref)?.[1];
        if (
            !version ||
            name.split('/')[0].toLowerCase() === owner?.toLowerCase()
        ) {
            unchecked.add(name.toLowerCase());
            continue;
        }
        if (actions.length < MAX_ACTION_USES)
            actions.push({ name, version, path, line: i + 1 });
        else unchecked.add(name.toLowerCase());
    }
    return { actions, unchecked: [...unchecked] };
}

const listed = z
    .object({
        affected: z
            .array(
                z
                    .object({
                        package: z
                            .object({ name: z.string(), ecosystem: z.string() })
                            .passthrough()
                            .optional(),
                        ranges: z.array(z.unknown()).optional(),
                        versions: z.array(z.string()).optional(),
                    })
                    .passthrough(),
            )
            .optional(),
    })
    .passthrough();

/**
 * Whether an advisory covers an action at a version. OSV does not compare
 * versions of actions (a query with one always answers empty), so this does,
 * from the ranges it publishes. A version it lists by itself counts only when
 * both name a full release: `1` alone would mark every use of `@v1`, long
 * after the bad release was replaced.
 */
export function actionAffected(
    body: unknown,
    name: string,
    version: string,
): boolean {
    const key = packageKey(name, GITHUB_ACTIONS);
    const detail = advisoryDetail(body, new Set([key]));
    const parsed = listed.safeParse(body);
    if (!detail || !parsed.success) return false;
    const { malicious, ...plain } = detail;
    if (fixFor(plain, name, version, GITHUB_ACTIONS)) return true;
    const entries = (parsed.data.affected ?? []).filter(
        (a) =>
            a.package &&
            packageKey(a.package.name, a.package.ecosystem as never) === key,
    );
    if (
        RELEASE.test(version) &&
        entries.some((a) =>
            a.versions?.some((v) => RELEASE.exec(v)?.[1] === version),
        )
    )
        return true;
    // A malicious action with no version named is bad at every version.
    return (
        !!malicious &&
        entries.some((a) => !a.ranges?.length && !a.versions?.length)
    );
}

/** Advisories read per check to compare versions. */
const MAX_READ = 100;

/**
 * The advisories that cover each action, by `name@version`. `lookup` asks OSV
 * by name alone and answers in the same order. Names are matched exactly
 * there, and GitHub ignores case, so the lower-case name is asked too.
 */
export async function actionAdvisories(
    uses: { name: string; version: string }[],
    lookup: (names: string[]) => Promise<string[][]>,
    read: (id: string) => Promise<unknown>,
): Promise<{ ids: Map<string, string[]>; partial: boolean }> {
    const names = [
        ...new Set(uses.flatMap((u) => [u.name, u.name.toLowerCase()])),
    ];
    const found = names.length ? await lookup(names) : [];
    const byName = new Map<string, Set<string>>();
    names.forEach((n, i) => {
        const set = byName.get(n.toLowerCase()) ?? new Set<string>();
        for (const id of found[i] ?? []) set.add(id);
        byName.set(n.toLowerCase(), set);
    });
    const all = [...new Set([...byName.values()].flatMap((s) => [...s]))]
        .filter((id) => ADVISORY_ID.test(id))
        .sort();
    const bodies = new Map<string, unknown>();
    const wanted = all.slice(0, MAX_READ);
    // A failed read throws: an advisory not compared must not read as clean.
    for (let i = 0; i < wanted.length; i += 5)
        await Promise.all(
            wanted
                .slice(i, i + 5)
                .map(async (id) => bodies.set(id, await read(id))),
        );
    const ids = new Map<string, string[]>();
    for (const u of uses)
        ids.set(
            u.name + '@' + u.version,
            [...(byName.get(u.name.toLowerCase()) ?? [])]
                .filter(
                    (id) =>
                        bodies.has(id) &&
                        actionAffected(bodies.get(id), u.name, u.version),
                )
                .sort(),
        );
    return { ids, partial: all.length > wanted.length };
}
