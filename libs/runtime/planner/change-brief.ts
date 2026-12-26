import { posix } from 'path';

import { redactPatterns } from '@libs/runtime/redaction';

import { type FileCommit, modelView, redactForModel, type RepoReader } from './repo-reader';

// What the planner is told about a change before it looks for anything: what
// the pull request says it is for, how the app runs, what is around the
// changed files, their history and their tests. Kody collects it, so no plan
// depends on the model remembering to ask. Nothing here knows a language or a
// framework: names and texts go as the repository has them, and the model
// says what they are.

export const BRIEF_LIMITS = {
    /** Characters of the whole brief: every step of the round sends it again. */
    chars: 5_000,
    titleChars: 300,
    descriptionChars: 1_800,
    recipeChars: 1_200,
    /** Changed files whose surroundings, history and tests are read. */
    files: 4,
    dirs: 6,
    listedDirs: 40,
    /** Directories listed at once: each is one request to the product. */
    listsAtOnce: 8,
    entriesPerDir: 40,
    commitsPerFile: 5,
    subjectChars: 140,
    tests: 8,
    /** The collection stops here: a slow Git API costs the brief its history, never the plan. */
    millis: 8_000,
} as const;

export interface ChangeBrief {
    /** `dir` ('' is the root) and its entries, from the changed file up. */
    directories: Array<{ dir: string; entries: string[]; more?: number }>;
    /** Newest first, up to the base commit. `null`: it could not be read. */
    history: Array<{ file: string; commits: FileCommit[] | null }>;
    /** Test files named after a changed file. */
    tests: string[];
}

const dirOf = (path: string) => (posix.dirname(path) === '.' ? '' : posix.dirname(path));

/** The directory and every one above it, nearest first, the root last. */
function upwards(dir: string): string[] {
    const out: string[] = [];
    for (let d = dir; d; d = dirOf(d)) out.push(d);
    return [...out, ''];
}

const isTest = (path: string) => /(^|[/_.-])(tests?|specs?|e2e|__tests__)([/_.-]|$)|(Tests?|Spec|IT)\.[^./]+$/.test(path);
const stemOf = (path: string) => posix.basename(path).replace(/\..*$/, '');

/** Test files whose name holds a changed file's name, the nearest to it first. */
export function testsNamedAfter(paths: readonly string[], changed: readonly string[]): string[] {
    const out: string[] = [];
    for (const file of changed) {
        const stem = stemOf(file).toLowerCase();
        if (stem.length < 4) continue;
        const near = (p: string) => {
            const [a, b] = [file.split('/'), p.split('/')];
            let same = 0;
            while (same < a.length && a[same] === b[same]) same++;
            return same;
        };
        out.push(...paths.filter((p) => p !== file && isTest(p) && posix.basename(p).toLowerCase().includes(stem)).sort((a, b) => near(b) - near(a) || a.localeCompare(b)));
    }
    return [...new Set(out)].slice(0, BRIEF_LIMITS.tests);
}

const PROSE_OR_LOCK = /\.(md|mdx|rst|txt|adoc|lock|sum|snap|svg|png)$|(^|[/.-])lock\.[^/]+$|-lock\.[^/]+$|(^|\/)\.[^/]+\//i;

/**
 * The changed files the brief is about: those no route is known for first (what the planner has to trace), then by how much
 * the diff changes them. Tests, prose, lockfiles and dot directories last, whatever order the diff lists them in.
 */
export function briefedFiles(changedPaths: readonly string[], unmapped: readonly string[], changedLines: (path: string) => number): string[] {
    const last = (p: string) => Number(isTest(p) || PROSE_OR_LOCK.test(p));
    const traced = new Set(unmapped);
    return [...changedPaths]
        .sort((a, b) => last(a) - last(b) || Number(traced.has(b)) - Number(traced.has(a)) || changedLines(b) - changedLines(a))
        .slice(0, BRIEF_LIMITS.files);
}

/** Reads the brief at the base commit. A part that cannot be read is left out or marked unknown, never thrown. */
export async function readChangeBrief(base: RepoReader, files: readonly string[]): Promise<ChangeBrief> {
    const brief: ChangeBrief = { directories: [], history: files.map((file) => ({ file, commits: null })), tests: [] };
    // The root always goes: it says what the repository is. Then what is nearest to the change.
    const dirs = [...new Set(['', ...files.flatMap((f) => upwards(dirOf(f)))])].slice(0, BRIEF_LIMITS.listedDirs);
    const listed = async () => {
        const found: Array<{ dir: string; entries: string[] }> = [];
        for (let i = 0; i < dirs.length; i += BRIEF_LIMITS.listsAtOnce) {
            const some = dirs.slice(i, i + BRIEF_LIMITS.listsAtOnce);
            found.push(...(await Promise.all(some.map((dir) => base.list(dir).then((entries) => ({ dir, entries }), () => ({ dir, entries: [] as string[] }))))));
        }
        brief.directories = found
            // A directory of directories only (src/main/java/org) says nothing and would take the place of the one with the build file.
            .filter((d) => d.entries.some((e) => !e.endsWith('/')))
            .slice(0, BRIEF_LIMITS.dirs)
            .map(({ dir, entries }) => {
                const more = entries.length - BRIEF_LIMITS.entriesPerDir;
                // Files first: a manifest or a build file says more than a sibling directory's name.
                const shown = [...entries].sort((a, b) => Number(a.endsWith('/')) - Number(b.endsWith('/'))).slice(0, BRIEF_LIMITS.entriesPerDir);
                return { dir, entries: shown, ...(more > 0 ? { more } : {}) };
            });
        const paths = base.paths ? await base.paths() : found.flatMap(({ dir, entries }) => entries.filter((e) => !e.endsWith('/')).map((e) => (dir ? `${dir}/${e}` : e)));
        brief.tests = testsNamedAfter(paths, files);
    };
    const past = files.map(async (file, i) => {
        if (base.history) brief.history[i] = { file, commits: await base.history(file, BRIEF_LIMITS.commitsPerFile) };
    });
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<void>((resolve) => (timer = setTimeout(resolve, BRIEF_LIMITS.millis)));
    await Promise.race([Promise.allSettled([listed(), ...past]), late]);
    clearTimeout(timer);
    // A copy: a read that ends after the time is up does not change what the prompt was built from.
    return { directories: [...brief.directories], history: [...brief.history], tests: [...brief.tests] };
}

export interface BriefSource {
    pullRequest?: { title?: string; description?: string };
    howItRuns?: { recipePath: string; recipe: string };
}

const flat = (text: string, chars: number) => redactPatterns(text).text.replace(/\s+/g, ' ').trim().slice(0, chars);
/** A file name on one line: Git allows a line break in one. */
// eslint-disable-next-line no-control-regex -- matching a control character is the point
const nameOf = (path: string) => path.replace(/[\u0000-\u001f\u007f\u2028\u2029]+/g, ' ');
const clip = (text: string, chars: number) => (text.length > chars ? `${text.slice(0, chars)}\n[cut at ${chars} characters]` : text);

/** What the pull request says, as the prompt carries it on every round. */
export function intentForPrompt(pr: BriefSource['pullRequest']): string | undefined {
    const title = flat(pr?.title ?? '', BRIEF_LIMITS.titleChars);
    const description = clip(redactPatterns(pr?.description ?? '').text.trim(), BRIEF_LIMITS.descriptionChars);
    return title || description ? JSON.stringify({ ...(title ? { title } : {}), ...(description ? { description } : {}) }) : undefined;
}

/** The rest of the brief, inside what BRIEF_LIMITS.chars leaves after `used`; the least useful part is the one cut. */
export function briefForPrompt(brief: ChangeBrief | undefined, howItRuns: BriefSource['howItRuns'], used = 0): string | undefined {
    const lines: string[] = [];
    if (howItRuns?.recipe.trim()) lines.push(`How the app is started (${howItRuns.recipePath}):\n${clip(modelView(howItRuns.recipePath, howItRuns.recipe.trim()), BRIEF_LIMITS.recipeChars)}`);
    for (const h of brief?.history ?? []) {
        const commits = h.commits?.map((c) => `${c.sha.slice(0, 8)}${c.date ? ` ${c.date.slice(0, 10)}` : ''} ${flat(redactForModel(h.file, c.subject), BRIEF_LIMITS.subjectChars)}`);
        lines.push(`Last commits of ${nameOf(h.file)}: ${commits === undefined ? 'not known' : commits.length ? `\n${commits.join('\n')}` : 'none at this commit'}`);
    }
    if (brief?.tests.length) lines.push(`Tests named after a changed file:\n${brief.tests.map(nameOf).join('\n')}`);
    for (const d of brief?.directories ?? []) lines.push(`${nameOf(d.dir) || '(root)'}: ${d.entries.map(nameOf).join(' ')}${d.more ? ` (and ${d.more} more)` : ''}`);
    const out: string[] = [];
    let left = BRIEF_LIMITS.chars - used;
    for (const line of lines) {
        if (line.length + 1 > left) continue;
        left -= line.length + 1;
        out.push(line);
    }
    return out.length ? out.join('\n') : undefined;
}
