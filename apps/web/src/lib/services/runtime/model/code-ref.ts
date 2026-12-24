import type { DiffRef } from "../contracts";

// "Changed in pkg/api/health.go:23": where the diff changes the code a
// finding reaches (ProbeVerdict.diffRef). Linked to the file at the PR's head
// commit when the page knows the PR's URL on GitHub, GitLab, Bitbucket, Azure
// Repos or Forgejo; plain text otherwise (a PR Kodus never reviewed).

export type CodeRef = {
    /** "pkg/api/health.go:23". */
    label: string;
    href?: string;
};

/** A PR URL and how to link a file at a commit on that platform; the host comes from the PR's own URL. */
const PLATFORMS: Array<{
    pr: RegExp;
    file: (m: RegExpExecArray, sha: string, path: string, line?: number) => string;
}> = [
    // GitHub (and GHES): /owner/repo/pull/N
    {
        pr: /^(https:\/\/[^/?#]+)\/([^/?#]+)\/([^/?#]+)\/pull\/\d+(?:[/?#].*)?$/,
        file: (m, sha, path, line) => `${m[1]}/${m[2]}/${m[3]}/blob/${sha}/${path}${line ? `#L${line}` : ""}`,
    },
    // GitLab: /group[/subgroup]/project/-/merge_requests/N
    {
        pr: /^(https:\/\/[^/?#]+)\/((?:[^/?#]+\/)+?[^/?#]+)\/-\/merge_requests\/\d+(?:[/?#].*)?$/,
        file: (m, sha, path, line) => `${m[1]}/${m[2]}/-/blob/${sha}/${path}${line ? `#L${line}` : ""}`,
    },
    // Bitbucket Cloud: /workspace/repo/pull-requests/N
    {
        pr: /^(https:\/\/bitbucket\.org)\/([^/?#]+)\/([^/?#]+)\/pull-requests\/\d+(?:[/?#].*)?$/,
        file: (m, sha, path, line) => `${m[1]}/${m[2]}/${m[3]}/src/${sha}/${path}${line ? `#lines-${line}` : ""}`,
    },
    // Azure Repos: /org/project/_git/repo/pullrequest/N
    {
        pr: /^(https:\/\/[^/?#]+\/(?:[^/?#]+\/)*?[^/?#]+\/_git\/[^/?#]+)\/pullrequest\/\d+(?:[/?#].*)?$/,
        file: (m, sha, path, line) =>
            `${m[1]}?path=/${path}&version=GC${sha}${line ? `&line=${line}&lineEnd=${line}&lineStartColumn=1&lineEndColumn=1` : ""}`,
    },
    // Forgejo: /owner/repo/pulls/N
    {
        pr: /^(https:\/\/[^/?#]+)\/([^/?#]+)\/([^/?#]+)\/pulls\/\d+(?:[/?#].*)?$/,
        file: (m, sha, path, line) => `${m[1]}/${m[2]}/${m[3]}/src/commit/${sha}/${path}${line ? `#L${line}` : ""}`,
    },
];
const SHA = /^[0-9a-f]{7,40}$/i;

/** A repository-relative path the link may carry: no scheme, no `..`, no leading slash. */
const safePath = (file: string) =>
    file !== "" &&
    !file.startsWith("/") &&
    !file.includes("\\") &&
    !/^[a-z][a-z0-9+.-]*:/i.test(file) &&
    file.split("/").every((seg) => seg !== "" && seg !== "." && seg !== "..");

export const codeRefOf = (
    ref: DiffRef | undefined,
    pr?: { url?: string; headSha?: string },
): CodeRef | undefined => {
    const file = ref?.file?.trim();
    if (!file) return undefined;
    const line =
        typeof ref?.line === "number" &&
        Number.isInteger(ref.line) &&
        ref.line > 0
            ? ref.line
            : undefined;
    const label = line ? `${file}:${line}` : file;
    if (!pr?.url || !pr?.headSha || !SHA.test(pr.headSha) || !safePath(file))
        return { label };
    const path = file.split("/").map(encodeURIComponent).join("/");
    for (const platform of PLATFORMS) {
        const m = platform.pr.exec(pr.url);
        if (m) return { label, href: platform.file(m, pr.headSha, path, line) };
    }
    return { label };
};
