import type { PackageReach } from "@libs/security-scan/domain/advisory-details";

/** What the Dependencies tab knows about one package row of a scan. */
export type PackageRow = {
    name: string;
    version: string;
    /** The lockfile or manifest the scan read it from. */
    path: string;
    /** "root": the repository asks for it. Anything else: another package or the lockfile. */
    parent: string;
    advisories: string[];
    ecosystem?: string;
    reach?: PackageReach;
};

export type PackageContext = {
    /** Its packages were looked up (alerts on, or a catalog is configured). */
    advisoriesChecked: boolean;
    /** The lowest version that fixes it, from the advisory details, when known. */
    fixedIn?: string;
};

export const packageId = (p: Pick<PackageRow, "name" | "version">) =>
    p.name + "@" + p.version;

/** Direct when the repository's own manifest asks for it; transitive otherwise. */
export const isDirect = (p: Pick<PackageRow, "parent">) => p.parent === "root";

/**
 * Where the code uses it. The search is literal: finding nothing is "not
 * found by literal search", never "not reachable", and only packages with
 * advisories are searched, so the others are "not checked".
 */
export function reachText(reach?: PackageReach): string {
    if (!reach) return "reach not checked";
    if (reach.status === "unused") return "not found by literal search";
    return "imported at " + reach.file + ":" + reach.line;
}

/** What the advisories say about a fix; never "no fixed version" when nothing was looked up. */
export function fixText(p: PackageRow, ctx: PackageContext): string {
    if (!ctx.advisoriesChecked) return "advisories not checked";
    if (ctx.fixedIn) return "fixed in " + ctx.fixedIn;
    return p.advisories.length
        ? "no fixed version listed"
        : "no advisories listed";
}

/**
 * One answer per package: which manifest, direct or transitive, whether the
 * code imports it, and the fixed version.
 */
export function packageAnswer(p: PackageRow, ctx: PackageContext): string {
    return (
        packageId(p) +
        ": in " +
        p.path +
        ", " +
        (isDirect(p) ? "direct" : "transitive") +
        ", " +
        reachText(p.reach) +
        ", " +
        fixText(p, ctx) +
        "."
    );
}

/** name or name@version, any case; a partial version matches by prefix. */
export function packageMatches(
    query: string,
    p: Pick<PackageRow, "name" | "version">,
): boolean {
    const q = query.trim().toLowerCase();
    if (!q) return true;
    const id = packageId(p).toLowerCase();
    return q.includes("@") && q.lastIndexOf("@") > 0
        ? id.startsWith(q)
        : id.includes(q);
}

/** The gap line for lockfiles the read did not open. */
export const unreadLockfilesText = (paths: string[]) =>
    "These lockfiles were not read: " + paths.join(", ") + ".";
