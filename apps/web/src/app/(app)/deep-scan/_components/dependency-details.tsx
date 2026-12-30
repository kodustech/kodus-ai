"use client";

import { useEffect, useMemo, useState } from "react";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import {
    fixText,
    isDirect,
    negativeAnswerText,
    packageId,
    packageMatches,
    packagesCutText,
    reachText,
    unreadLockfilesText,
    withoutLockText,
} from "@services/security-scans/package-answer";
import {
    READ_GAP_AREAS,
    READ_GAP_TEXT,
    readGaps,
} from "@services/security-scans/read-gaps";
import type {
    AdvisoryMonitoring,
    SecurityScan,
} from "@services/security-scans/types";
import { Download } from "lucide-react";

import { advisoriesUnchecked, AlertsRecheck } from "./alerts-recheck";
import { CheckedRows, type CheckedLine as Line } from "./checked-rows";
import { DependencyAdvisories } from "./dependency-advisories";
import { cyclone, sharedPackages, sourceKey, unreadLockfiles } from "./sbom";

type Report = NonNullable<SecurityScan["applicationReport"]>;
type Source = Report["sources"][number];

const count = (n: number) => n.toLocaleString("en-US");
const plural = (n: number, one: string, many = one + "s") =>
    `${count(n)} ${n === 1 ? one : many}`;
const sentence = (text: string) => text[0].toUpperCase() + text.slice(1) + ".";

/** One package of one file, with every way it gets in. */
type Row = {
    id: string;
    source: Source;
    package: Source["packages"][number];
    advisories: string[];
    via: string[];
    direct: boolean;
};

const keyOf = (p: { name: string; version: string; ecosystem?: string }) =>
    (p.ecosystem ?? "npm") + ":" + packageId(p);

/** The live check speaks for this scan: it ran, and on this scan's list. */
const live = (m?: AdvisoryMonitoring) =>
    !!m?.enabled && !!m.checkedAt && !m.otherScan;

const sameRepository = ({ repository: a }: Source, scan: SecurityScan) => {
    const b = scan.repository;
    return (
        (a.id ? a.id === b.id : a.fullName === b.fullName) &&
        (!a.platform || !b.platform || a.platform === b.platform) &&
        (!a.host || !b.host || a.host === b.host)
    );
};

/**
 * Whose packages the live check looked up: the scanned repository's own.
 * A linked repository's stay as the scan left them.
 */
const isOwn = (report: Report, scan: SecurityScan, source: Source) =>
    report.sources.length === 1 || sameRepository(source, scan);

/** A range, a tag or a git reference: the lookup takes exact versions only. */
const EXACT_VERSION = /^\d[\w.+!-]*$/;

function packageRows(
    scan: SecurityScan,
    report: Report,
    monitoring?: AdvisoryMonitoring,
): Row[] {
    // A whole live check of this repository's list is the answer for it: a
    // package it does not name has no advisory now, whatever the scan saw.
    const whole =
        live(monitoring) && !monitoring?.failed && !monitoring?.partial;
    const known = new Map(
        (live(monitoring) ? (monitoring?.packages ?? []) : []).map((p) => [
            keyOf(p),
            p.advisories.map((a) => a.cve ?? a.id),
        ]),
    );
    const rows = new Map<string, Row>();
    for (const source of report.sources)
        for (const p of source.packages) {
            const id = [sourceKey(source.repository), keyOf(p), p.path].join(
                "|",
            );
            const row = rows.get(id) ?? {
                id,
                source,
                package: p,
                advisories:
                    known.get(keyOf(p)) ??
                    (whole && isOwn(report, scan, source) ? [] : p.advisories),
                via: [],
                direct: false,
            };
            if (isDirect(p)) row.direct = true;
            else if (p.parent !== "lockfile") row.via.push(p.parent);
            rows.set(id, row);
        }
    return [...rows.values()].sort(
        (a, b) =>
            b.advisories.length - a.advisories.length ||
            Number(b.direct) - Number(a.direct),
    );
}

/** Whether the scan listed every package, and what it left out. */
function listLine(scan: SecurityScan, report: Report, total: number): Line {
    const notes = report.sources.flatMap((s) => [
        ...(unreadLockfiles(s).length
            ? [unreadLockfilesText(unreadLockfiles(s))]
            : []),
        ...(s.manifestsWithoutLock?.length
            ? [withoutLockText(s.manifestsWithoutLock)]
            : []),
        ...(s.packagesCut?.notListed
            ? [
                  packagesCutText({
                      listed: s.packages.length,
                      notListed: s.packagesCut.notListed,
                  }),
              ]
            : []),
    ]);
    // The rest of what this area did not read, unless said by name above.
    const gaps = [
        ...new Set([...(scan.readGaps ?? []), ...readGaps(report)]),
    ].filter(
        (g) =>
            READ_GAP_AREAS[g]?.includes("supply") &&
            g !== "advisories" &&
            g !== "alerts-off",
    );
    const unnamed = gaps.filter(
        (g) => !((g === "packages" || g === "no-lockfile") && notes.length),
    );
    const text = [...notes, ...unnamed.map((g) => sentence(READ_GAP_TEXT[g]))];
    const ended = scan.status === "completed";
    if (!report.sources.length)
        return { status: "Not checked", text: "No package file was read." };
    return {
        status:
            !total && gaps.includes("no-lockfile")
                ? "Not checked"
                : text.length || !ended
                  ? "Partly checked"
                  : "Checked",
        text: [
            total ? `${plural(total, "package")}.` : "No packages found.",
            ...text,
        ].join(" "),
    };
}

/** Whether the packages were compared with known vulnerabilities. */
function vulnerabilityLine(
    scan: SecurityScan,
    report: Report,
    monitoring: AdvisoryMonitoring | undefined,
    total: number,
): Line {
    const left = report.sources.reduce((n, s) => n + (s.uncheckedDeps ?? 0), 0);
    const notSent = left
        ? ` ${plural(left, "private or unpinned package")} could not be checked.`
        : "";
    const actions = report.sources.reduce(
        (n, s) => n + (s.uncheckedActions ?? 0),
        0,
    );
    const actionsLeft = actions
        ? ` ${plural(actions, "GitHub Action")} could not be checked: from the owner of this repository, or with no version written on the line.`
        : "";
    if (monitoring?.enabled && live(monitoring)) {
        const when = `Last check ${new Date(monitoring.checkedAt!).toLocaleString()}`;
        if (!monitoring.tracked)
            return {
                status: "Not checked",
                text: "None of these packages can be checked on OSV.dev.",
            };
        const linked = report.sources
            .filter((s) => !isOwn(report, scan, s) && !s.advisoriesChecked)
            .reduce((n, s) => n + s.packages.length, 0);
        const linkedLeft = linked
            ? ` ${plural(linked, "package")} of linked repositories ${linked === 1 ? "was" : "were"} not looked up.`
            : "";
        const text = `${when}, ${plural(monitoring.tracked, "package version")}.${notSent}${actionsLeft}${linkedLeft}`;
        return monitoring.failed
            ? {
                  status: "Partly checked",
                  text: `${text} The newest check failed, so this may be out of date.`,
              }
            : {
                  status:
                      monitoring.partial || left || actions || linked
                          ? "Partly checked"
                          : "Checked",
                  text,
              };
    }
    if (report.catalog)
        return {
            status: "Checked",
            text: "Compared with your configured catalog only.",
        };
    const listed = report.sources.filter((s) => s.packages.length);
    const checked = listed.filter((s) => s.advisoriesChecked);
    if (listed.length && checked.length === listed.length)
        return {
            status: left || actions ? "Partly checked" : "Checked",
            text: `Compared with OSV.dev during the scan.${notSent}${actionsLeft}`,
        };
    if (!total)
        return {
            status: "Not checked",
            text: report.sources.some((s) => s.manifestsWithoutLock?.length)
                ? "There is no package list to check yet."
                : "Nothing to check.",
        };
    const why = monitoring?.enabled
        ? monitoring.failed || listed.some((s) => s.advisoriesFailed)
            ? `OSV.dev did not answer. ${monitoring.alerts ? "Kodus tries again in a few minutes." : "Check again in a moment."}`
            : monitoring.otherScan
              ? "The results are in the latest Dependencies scan."
              : "Waiting for the first check, which takes a few minutes."
        : listed.some((s) => s.advisoriesFailed)
          ? "OSV.dev did not answer during the scan. Run the scan again."
          : "Some of them were not looked up on OSV.dev.";
    return {
        status: checked.length ? "Partly checked" : "Not checked",
        text: why,
    };
}

/**
 * The dependencies of one report, each thing said once: what was checked,
 * what to check or to upgrade, and the packages.
 */
export function DependencyDetails({
    scan,
    report,
    focus,
}: {
    scan: SecurityScan;
    report: Report;
    /** The package (name@version) a link opened. */
    focus?: string;
}) {
    const [monitoring, setMonitoring] = useState(report.monitoring);
    const rows = useMemo(
        () => packageRows(scan, report, monitoring),
        [scan, report, monitoring],
    );
    const vulnerabilities = vulnerabilityLine(
        scan,
        report,
        monitoring,
        rows.length,
    );
    // Never looked up, and nothing under way that will: a choice saved after
    // this scan ran is only for the next one.
    const off =
        advisoriesUnchecked(report) &&
        (!monitoring?.enabled ||
            (!monitoring.alerts &&
                !monitoring.checkedAt &&
                !monitoring.failed));
    const list = listLine(scan, report, rows.length);
    // Not checked, the notice below says both but a list cut short.
    const lines = [
        ...(off && list.status === "Checked"
            ? []
            : [["Package list", list] as const]),
        ...(off ? [] : [["Known vulnerabilities", vulnerabilities] as const]),
    ];
    return (
        <div className="space-y-5">
            <CheckedRows lines={lines} />
            {off ? (
                <AlertsRecheck
                    scan={scan}
                    packages={rows.length}
                    onChecked={setMonitoring}
                />
            ) : (
                monitoring &&
                ["completed", "stopped_by_budget"].includes(scan.status) && (
                    <DependencyAdvisories
                        scan={scan}
                        initial={monitoring}
                        onChange={setMonitoring}
                        embedded
                        focus={focus}
                    />
                )
            )}
            {rows.length > 0 && (
                <Packages
                    scan={scan}
                    report={report}
                    rows={rows}
                    monitoring={monitoring}
                    checked={vulnerabilities.status !== "Not checked"}
                    whole={list.status === "Checked"}
                    focus={focus}
                />
            )}
        </div>
    );
}

/** Packages shown before more are asked for. */
const STEP = 25;

function Packages({
    scan,
    report,
    rows,
    monitoring,
    checked,
    whole,
    focus,
}: {
    scan: SecurityScan;
    report: Report;
    rows: Row[];
    monitoring?: AdvisoryMonitoring;
    /** Off: no column says anything of a package's vulnerabilities. */
    checked: boolean;
    /** Off: the list was cut, and a search says so. */
    whole: boolean;
    focus?: string;
}) {
    const linked = focus?.includes("@") ? focus : "";
    const [query, setQuery] = useState(linked);
    const [limit, setLimit] = useState(STEP);
    useEffect(() => {
        if (linked) setQuery(linked);
    }, [linked]);
    const several = report.sources.length > 1;
    const shared = several ? sharedPackages(report) : [];
    const found = rows.filter((r) => packageMatches(query, r.package));
    const fixedIn = new Map(
        (monitoring?.packages ?? []).flatMap((p) =>
            p.upgradeTo ? [[keyOf(p), p.upgradeTo]] : [],
        ),
    );
    const vulnerabilityText = (row: Row) => {
        const p = row.package;
        const sourceChecked =
            report.catalog ||
            !!row.source.advisoriesChecked ||
            (live(monitoring) &&
                !monitoring?.failed &&
                !monitoring?.partial &&
                isOwn(report, scan, row.source));
        if (
            !row.advisories.length &&
            (!sourceChecked ||
                (!report.catalog && !EXACT_VERSION.test(p.version)))
        )
            return "Not checked";
        // Not found is not the same as safe: some names are never sent.
        if (!row.advisories.length) return "None known";
        return [
            row.advisories.join(", "),
            fixText(
                { ...p, advisories: row.advisories },
                { advisoriesChecked: true, fixedIn: fixedIn.get(keyOf(p)) },
            ),
            p.reach && reachText(p.reach),
        ]
            .filter(Boolean)
            .join(" · ");
    };
    return (
        <section aria-label="Packages" className="space-y-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
                <h4 className="font-semibold">
                    {plural(rows.length, "package")}
                </h4>
                <div className="flex flex-wrap gap-2">
                    {report.sources.map((s) => (
                        <Button
                            key={sourceKey(s.repository)}
                            size="xs"
                            variant="cancel"
                            leftIcon={<Download />}
                            onClick={() => downloadSbom(s, report.catalog)}>
                            Download SBOM
                            {several ? ` of ${s.repository.fullName}` : ""}
                        </Button>
                    ))}
                </div>
            </div>
            {(rows.length > 10 || !whole || !!linked) && (
                <Input
                    size="md"
                    type="search"
                    value={query}
                    aria-label="Search packages or name@version"
                    placeholder="Search packages or name@version"
                    onChange={(e) => {
                        setQuery(e.target.value);
                        setLimit(STEP);
                    }}
                />
            )}
            {found.length === 0 ? (
                <p role="status" className="text-text-secondary py-2 text-xs">
                    {notFoundText(report)}
                </p>
            ) : (
                <div className="border-card-lv3/60 overflow-x-auto rounded-xl border">
                    <table className="w-full min-w-[34rem] text-left text-xs">
                        <thead className="bg-card-lv2 text-text-secondary">
                            <tr>
                                {[
                                    "Package",
                                    "Used by",
                                    "File",
                                    ...(checked ? ["Vulnerabilities"] : []),
                                ].map((h) => (
                                    <th
                                        key={h}
                                        scope="col"
                                        className="px-3 py-2 font-medium">
                                        {h}
                                    </th>
                                ))}
                            </tr>
                        </thead>
                        <tbody className="divide-card-lv3/60 text-text-secondary divide-y">
                            {found.slice(0, limit).map((row) => (
                                <tr key={row.id}>
                                    <td className="text-text-primary px-3 py-2.5 font-medium wrap-anywhere">
                                        {packageId(row.package)}
                                        {row.package.ecosystem &&
                                            row.package.ecosystem !== "npm" && (
                                                <span className="text-text-tertiary font-normal">
                                                    {" "}
                                                    {row.package.ecosystem}
                                                </span>
                                            )}
                                    </td>
                                    <td className="px-3 py-2.5 wrap-anywhere">
                                        {usedBy(row)}
                                    </td>
                                    <td className="px-3 py-2.5 wrap-anywhere">
                                        {several
                                            ? row.source.repository.fullName +
                                              " · "
                                            : ""}
                                        {row.package.path}
                                    </td>
                                    {checked && (
                                        <td
                                            className={`px-3 py-2.5 wrap-anywhere ${row.advisories.length ? "text-text-primary" : ""}`}>
                                            {vulnerabilityText(row)}
                                        </td>
                                    )}
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            {found.length > limit && (
                <Button
                    size="xs"
                    variant="cancel"
                    onClick={() => setLimit((n) => n + STEP * 4)}>
                    Show more ({count(found.length - limit)} left)
                </Button>
            )}
            {shared.length > 0 && (
                <details className="text-text-secondary text-xs">
                    <summary className="cursor-pointer">
                        {plural(shared.length, "package version")} used by more
                        than one repository
                    </summary>
                    {shared.map(([id, repos]) => (
                        <p key={id}>
                            {id}: {[...repos].join(", ")}
                        </p>
                    ))}
                </details>
            )}
        </section>
    );
}

/** "Your code", or the packages that bring it in. */
function usedBy({ direct, via }: Row) {
    const names = [...new Set(via)];
    return (
        [
            direct && "Your code",
            names.length &&
                names.slice(0, 2).join(", ") +
                    (names.length > 2 ? ` and ${names.length - 2} more` : ""),
        ]
            .filter(Boolean)
            .join(", ") || "Another package"
    );
}

/** Never "not present" of a list that was cut. */
function notFoundText(report: Report) {
    const sum = (pick: (s: Source) => number) =>
        report.sources.reduce((n, s) => n + pick(s), 0);
    return negativeAnswerText({
        listed: sum((s) => s.packages.length),
        // Unknown on a scan from before the count.
        notListed: report.sources.some((s) => s.packagesCut)
            ? sum((s) => s.packagesCut?.notListed ?? 0)
            : undefined,
        directNotListed: sum((s) => s.packagesCut?.directNotListed ?? 0),
        lockfilesNotRead: [...new Set(report.sources.flatMap(unreadLockfiles))],
        catalogOnly: report.catalog,
    });
}

function downloadSbom(source: Source, catalog: boolean) {
    const a = document.createElement("a");
    a.href = URL.createObjectURL(
        new Blob([JSON.stringify(cyclone(source, catalog), null, 2)], {
            type: "application/json",
        }),
    );
    a.download = "bom.json";
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
