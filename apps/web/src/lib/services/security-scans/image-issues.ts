import type { Issue } from "./cloud-issues";

type Resource = { kind: string; name: string; path: string; line?: number };

/**
 * A base image reference and how much it can change under the build:
 * - moving: no tag or `latest`, a different image on most pushes.
 * - tag: a version tag, which the publisher can push again.
 * Pinned references (`@sha256:`) and `scratch` are not issues.
 */
export function imageRisk(ref: string): "moving" | "tag" | undefined {
    if (ref.includes("@sha256:") || ref === "scratch") return undefined;
    const last = ref.split("/").pop() ?? ref;
    const tag = last.includes(":") ? last.split(":").pop() : undefined;
    return !tag || tag === "latest" ? "moving" : "tag";
}

/**
 * The command a developer runs to read the digest a tag points to today.
 * Kodus never calls the registry itself: references come from the
 * repository, and a call would reach whatever host they name.
 */
export const digestCommand = (ref: string) =>
    "docker buildx imagetools inspect '" +
    ref.replace(/'/g, "") +
    "' --format '{{json .Manifest.Digest}}'";

const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
// Compose files mostly run on developer machines: one step less urgent.
const COMPOSE = /(^|\/)(docker-)?compose(\.[\w-]+)?\.ya?ml$/;
const severity = (risk: "moving" | "tag", path: string) =>
    COMPOSE.test(path)
        ? risk === "moving"
            ? "medium"
            : "low"
        : risk === "moving"
          ? "high"
          : "medium";

/**
 * One issue per image reference that is not pinned to a digest, with each
 * line that uses it (Dockerfile, Compose, Kubernetes). Moving references (no tag, `latest`) first.
 */
export function imageIssues(
    sources: { repository: { fullName?: string }; resources: Resource[] }[],
): Issue[] {
    const byRef = new Map<string, Issue>();
    for (const source of sources)
        for (const r of source.resources) {
            if (r.kind !== "image") continue;
            const risk = imageRisk(r.name);
            if (!risk) continue;
            let issue = byRef.get(r.name);
            if (!issue) {
                issue = {
                    key: "image:" + r.name,
                    kind: "hygiene",
                    title: r.name,
                    severity: severity(risk, r.path),
                    source:
                        risk === "moving"
                            ? "No version: a different image on most pushes"
                            : "Version tag: the publisher can push it again",
                    fix: {
                        text:
                            "Pin the digest where the image is named (the FROM line, or image: in Compose and Kubernetes): " +
                            r.name +
                            "@sha256:<digest>. Read the digest the tag points to today with the command below, check it is the image you expect, and commit the change.",
                        command: digestCommand(r.name),
                    },
                    commandLabel: "Copy digest command",
                    resources: [],
                };
                byRef.set(r.name, issue);
            }
            const here = severity(risk, r.path);
            if (rank[here] < rank[issue.severity]) issue.severity = here;
            const id =
                (sources.length > 1 && source.repository.fullName
                    ? source.repository.fullName + "/"
                    : "") +
                r.path +
                (r.line ? ":" + r.line : "");
            if (!issue.resources.some((x) => x.id === id))
                issue.resources.push({
                    id,
                    title: r.name,
                    command: digestCommand(r.name),
                });
        }
    return [...byRef.values()].sort(
        (a, b) =>
            rank[a.severity] - rank[b.severity] ||
            b.resources.length - a.resources.length ||
            a.title.localeCompare(b.title),
    );
}
