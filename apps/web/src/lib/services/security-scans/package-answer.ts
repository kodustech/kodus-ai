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

const count = (n: number) => n.toLocaleString("en-US");
const packages = (n: number) => count(n) + (n === 1 ? " package" : " packages");

/** What a source listed and what its cap or budget left out; see Source.packagesCut. */
export type PackageList = {
    /** Packages in the list the search runs over. */
    listed: number;
    /** Packages the cap left out; undefined on a scan that did not count them. */
    notListed?: number;
    directNotListed?: number;
    /** Lockfiles not opened, or cut by the read budget. */
    lockfilesNotRead?: string[];
    /** Advisories come from a catalog only: does not change what was listed. */
    catalogOnly?: boolean;
};

/**
 * The answer when a search finds nothing. Every negative carries its
 * denominator: a list that was cut never says "not present".
 */
export function negativeAnswerText(list: PackageList): string {
    const unread = list.lockfilesNotRead?.length
        ? " Lockfiles not read: " + list.lockfilesNotRead.join(", ") + "."
        : "";
    if (list.notListed && list.notListed > 0) {
        const direct = list.directNotListed
            ? ` ${count(list.directNotListed)} of them ${list.directNotListed === 1 ? "is a direct dependency" : "are direct dependencies"}.`
            : "";
        return (
            `Not in the ${packages(list.listed)} listed. ` +
            `${count(list.notListed)} not listed, so this does not rule it out.` +
            direct +
            unread
        );
    }
    // A scan from before the count: a list at the cap was probably cut.
    if (list.notListed === undefined && list.listed >= 1500)
        return (
            `Not in the ${packages(list.listed)} listed. ` +
            "The list may have been cut at 1,500." +
            unread
        );
    return (
        `Not in the ${packages(list.listed)} listed from the lockfiles the scan read.` +
        unread
    );
}

/** The line above a package table whose list was cut; empty when nothing was. */
export function packagesCutText(list: PackageList): string {
    if (!list.notListed) return "";
    return (
        `${packages(list.listed)} listed. ${count(list.notListed)} not listed: ` +
        "the list stops at 1,500 packages, direct dependencies first."
    );
}
