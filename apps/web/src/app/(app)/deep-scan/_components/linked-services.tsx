"use client";

import type { SecurityScan } from "@services/security-scans/types";

import { repositoryKey } from "./repository-filter";

type ServiceLink = NonNullable<
    NonNullable<SecurityScan["contractReport"]>["serviceLinks"]
>[number];

/**
 * The services each repository's latest opt-in scan saw it declare to its
 * linked repositories (OpenAPI, AsyncAPI and gRPC documents, catalog
 * references), narrowed to the selected repository when there is one.
 */
export function linkedReports(scans: SecurityScan[], selection: string) {
    const seen = new Set<string>();
    // The most recent opt-in run of each origin owns its current report.
    return scans.flatMap((scan) => {
        const key = repositoryKey(scan.repository);
        const report = scan.contractReport;
        if (!report || seen.has(key)) return [];
        seen.add(key);
        const serviceLinks = (report.serviceLinks ?? []).filter(
            ({ from, to }) =>
                !selection ||
                selection === key ||
                [from, to].some(
                    ({ repository }) => repositoryKey(repository) === selection,
                ),
        );
        if (!serviceLinks.length) return [];
        return [
            {
                uuid: scan.uuid,
                repository: scan.repository,
                partial: report.partial,
                serviceLinks,
            },
        ];
    });
}

function describe({ kind }: ServiceLink) {
    if (kind === "dependsOn") return "Declared service dependency";
    if (kind === "consumesApi") return "Declared API dependency";
    return `Identical ${kind} contract`;
}

export const LinkedServices = ({
    scans,
    selection,
}: {
    scans: SecurityScan[];
    selection: string;
}) => {
    const reports = linkedReports(scans, selection);
    if (!reports.length) return null;
    return (
        <section className="flex flex-col gap-3" aria-label="Linked services">
            <h2 className="text-base font-semibold">Linked services</h2>
            {reports.map(({ uuid, repository, partial, serviceLinks }) => (
                <div
                    key={uuid}
                    className="border-card-lv3/60 rounded-xl border p-4">
                    <p className="text-sm">
                        {repository.fullName}
                        {partial && " · Partial coverage"}
                    </p>
                    <ul className="divide-card-lv3/60 divide-y">
                        {serviceLinks.map((link) => {
                            const { kind, from, to } = link;
                            const declared =
                                kind === "dependsOn" || kind === "consumesApi";
                            return (
                                <li
                                    key={JSON.stringify([kind, from, to])}
                                    className="py-3 text-sm">
                                    <p>
                                        {from.repository.fullName}{" "}
                                        {declared ? "→" : "·"}{" "}
                                        {to.repository.fullName}
                                    </p>
                                    <p className="text-text-secondary text-xs break-all">
                                        {describe(link)} · {from.file}@
                                        {from.repository.revision.slice(0, 8)} ·{" "}
                                        {to.file}@
                                        {to.repository.revision.slice(0, 8)}
                                    </p>
                                </li>
                            );
                        })}
                    </ul>
                </div>
            ))}
        </section>
    );
};
