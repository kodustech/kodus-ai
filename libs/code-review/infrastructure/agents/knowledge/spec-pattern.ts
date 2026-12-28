import { isFileMatchingGlob } from '@libs/common/utils/glob-utils';

/**
 * Specs a custom agent follows by path pattern (`openspec/changes/**`): the
 * contract of each change, kept in the repository, one per pull request.
 * Nothing under the pattern is loaded into the prompt. A file under it can be
 * quoted as a source once the agent has read it in this review and the file
 * belongs to the pull request (see `specBelongsToPullRequest`).
 */

/** Whether a custom agent the config runs links a spec: the review then
 *  needs the pull request's full file list, which a spec must belong to. */
export function customAgentsLinkASpec(config: {
    customAgents?: ReadonlyArray<{ id?: string; enabled?: boolean }>;
    knowledge?: ReadonlyArray<{ kind?: string; linkedTo?: readonly unknown[] }>;
}): boolean {
    const agents = new Set(
        (config.customAgents ?? [])
            .filter((agent) => agent?.id && agent.enabled !== false)
            .map((agent) => agent.id),
    );
    return (config.knowledge ?? []).some(
        (item) =>
            item?.kind === 'spec' &&
            (item.linkedTo ?? []).some(
                (target) =>
                    typeof target === 'object' &&
                    target !== null &&
                    agents.has((target as { agentId?: string }).agentId),
            ),
    );
}

/** Files a spec can be: prose a team writes a contract in. Not `.mdc`,
 *  which is an IDE rule file. */
export const SPEC_DOCUMENT_FILE = /\.(md|mdx|markdown|txt|rst|adoc)$/i;

/** A segment holding one of these is a glob, not a folder name: wildcards,
 *  classes, braces, an extglob opener or a leading negation. A plain `@` or
 *  `+` stays a folder name (`packages/@app/specs`). */
export const SPEC_GLOB_CHAR = /[*?[\]{}]|[!+@]\(|^!/;

/** Characters a path is written with; anything else ends one in prose. */
const PATH_CHAR = 'A-Za-z0-9_.\\-/';

/** Characters of a web link in prose: it ends at a space, a quote or a
 *  bracket (`[proposal](https://…)`). */
const LINK_CHAR = '[^\\s<>"\'`()[\\]]';

/** A web link to a file or folder: whatever a provider puts before the
 *  repository path (`blob/<ref>/`, `-/blob/<ref>/`, `src/<ref>/`,
 *  `browse/`, `?path=/`) ends with a `/`. */
const LINK = new RegExp(`https?://${LINK_CHAR}+`, 'g');

/** OpenSpec's folder of finished changes, under the changes folder. */
const SPEC_ARCHIVE_FOLDER = 'archive';

/** One file name written after a folder (`proposal.md`, `.notes.txt`): the
 *  file names that folder. */
const FILE_SEGMENT = '\\.?[A-Za-z0-9_\\-][A-Za-z0-9_.\\-]*\\.[A-Za-z0-9]+';

function stripLeading(path: string): string {
    return (path ?? '')
        .trim()
        .replace(/\\/g, '/')
        .replace(/^(\.\/+|\/+)+/, '');
}

/** The pattern as matched: a path with no glob character names a folder. */
export function specGlob(pattern: string): string {
    const p = stripLeading(pattern).replace(/\/+$/, '');
    return SPEC_GLOB_CHAR.test(p) ? p : `${p}/**`;
}

/** The folders before the first glob segment (`openspec/changes`). */
export function specLiteralPrefix(pattern: string): string {
    const literal: string[] = [];
    for (const segment of specGlob(pattern).split('/')) {
        if (SPEC_GLOB_CHAR.test(segment)) break;
        literal.push(segment);
    }
    return literal.join('/');
}

/** The linked pattern `file` is a spec under, if any: a document file the
 *  pattern matches. */
export function matchingSpecPattern(
    file: string,
    patterns: readonly string[],
): string | undefined {
    const f = stripLeading(file);
    if (!f || !SPEC_DOCUMENT_FILE.test(f)) return undefined;
    return patterns.find((pattern) =>
        isFileMatchingGlob(f, [specGlob(pattern)]),
    );
}

/**
 * A spec counts only for the pull request it belongs to: one the pull
 * request changes (any round, ignored files included), or one its title or
 * description names, by the file's path or a folder of it below the pattern's
 * literal prefix (`openspec/changes/add-refunds`), written as a path or in a
 * web link to it. A file path names its own folder too
 * (`openspec/changes/add-refunds/proposal.md`), and no folder above it:
 * `openspec/changes/archive/<one-change>` does not name `archive`.
 * A folder named `archive` holds changes and is not one, so naming it names
 * no spec. Another change's spec, or an archived one, the pull request
 * neither changes nor names does not count, however word for word the quote
 * is.
 */
export function specBelongsToPullRequest(
    file: string,
    pattern: string,
    pullRequest: { files: readonly string[]; text: string },
): boolean {
    const f = stripLeading(file);
    if (!f) return false;
    if (pullRequest.files.some((changed) => stripLeading(changed) === f)) {
        return true;
    }
    const text = decodeLinks(pullRequest.text ?? '').replace(
        new RegExp(`(^|[^${PATH_CHAR}])\\./+`, 'g'),
        '$1',
    );
    if (!text.trim()) return false;
    const prefix = specLiteralPrefix(pattern);
    const segments = f.split('/');
    const start = prefix ? prefix.split('/').length + 1 : 1;
    const named: string[] = [];
    for (let end = start; end <= segments.length; end++) {
        if (segments[end - 1] === SPEC_ARCHIVE_FOLDER) continue;
        named.push(segments.slice(0, end).join('/'));
    }
    const links = [...text.matchAll(LINK)].map(([link]) => link);
    return named.some((path) => {
        const name = `${escapeRegExp(path)}(?:/+${FILE_SEGMENT})?(?![A-Za-z0-9_\\-])(?!\\.[A-Za-z0-9])(?!/+\\.?[A-Za-z0-9_\\-])`;
        if (new RegExp(`(?<![${PATH_CHAR}])${name}`).test(text)) return true;
        // In a link the repository path follows a `/`. Tried at each `/`
        // instead of a lookbehind, which would scan the link back from every
        // position of a long one.
        const inLink = new RegExp(name, 'y');
        return links.some((link) => {
            for (
                let i = link.indexOf('/', link.indexOf('://') + 3);
                i !== -1;
                i = link.indexOf('/', i + 1)
            ) {
                inLink.lastIndex = i + 1;
                if (inLink.test(link)) return true;
            }
            return false;
        });
    });
}

/** Whether `file` is in an archive folder: a finished change. */
export function isArchivedSpec(file: string): boolean {
    return stripLeading(file)
        .split('/')
        .slice(0, -1)
        .includes(SPEC_ARCHIVE_FOLDER);
}

/** Each web link decoded: Azure Repos writes the path as `?path=%2F…`. A
 *  link that does not decode stays as written. */
function decodeLinks(text: string): string {
    return text.replace(LINK, (link) => {
        try {
            return decodeURIComponent(link);
        } catch {
            return link;
        }
    });
}

function escapeRegExp(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
