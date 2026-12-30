import {
    agentCoverageText,
    agentUnreadPaths,
    agentUnreadSummary,
} from "@services/security-scans/agent-inventory";
import {
    partialAreas,
    readGaps,
    type ReadGap,
} from "@services/security-scans/read-gaps";
import type { SecurityScan } from "@services/security-scans/types";

import type { CheckedLine } from "./checked-rows";

type Report = NonNullable<SecurityScan["applicationReport"]>;
type Source = Report["sources"][number];

const plural = (n: number, one: string, many = one + "s") =>
    `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** A Dockerfile or compose file, of the files that did not parse. */
export const CONTAINER_FILE =
    /(^|\/)(Dockerfile(\.|$)|(docker-)?compose[^/]*\.ya?ml$)/i;

/** A fact the scan states, unless it was cut (why) or did not end. */
function line(text: string, cut: string | undefined, ended: boolean) {
    const why =
        cut ??
        (ended
            ? undefined
            : "The scan did not finish, so some may be missing.");
    return {
        status: why ? "Partly checked" : "Checked",
        text: [text, why].filter(Boolean).join(" "),
    } satisfies CheckedLine;
}

const older = (what: string): CheckedLine => ({
    status: "Not checked",
    text: `This scan did not record ${what}. Run a new scan to see it.`,
});

function credentialsLine(
    scan: SecurityScan,
    sources: Source[],
    ended: boolean,
): CheckedLine {
    const sum = (pick: (s: Source) => number) =>
        sources.reduce((n, s) => n + pick(s), 0);
    const places = sum((s) => s.secretRisks?.length ?? 0);
    const unread = sources.some((s) => s.secretsUnread);
    const more = sources.some((s) => s.secretsMore);
    if (
        !places &&
        !unread &&
        !sources.some((s) => s.sensitiveFiles !== undefined)
    )
        return older("a search for credentials");
    const files = sum((s) => s.sensitiveFiles?.length ?? 0);
    const cut = [
        unread &&
            (places
                ? "The search did not finish. The places listed are the ones found before it stopped. Search the repository for the rest."
                : "The search did not finish and listed no places. Search the repository for credentials."),
        more &&
            `The repository has more than the ${plural(places, "place")} listed. Search it for the rest.`,
        sources.some((s) => s.sensitiveFilesMore) &&
            "There may be more credential files than the ones listed.",
        // A scan from before the file list searched the contents only.
        !sources.some((s) => s.sensitiveFiles !== undefined) &&
            "This scan did not look for committed credential files.",
    ].filter((t): t is string => !!t);
    return line(
        [
            unread
                ? ""
                : `Searched the files${sources.length > 1 ? ` of ${scan.repository.fullName} only` : ""} for keys, tokens and passwords. Values are never kept.`,
            files
                ? `${plural(files, "credential file")} found by name, not opened.`
                : "",
        ]
            .filter(Boolean)
            .join(" "),
        cut.join(" ") || undefined,
        ended,
    );
}

function agentsLine(sources: Source[], ended: boolean): CheckedLine {
    if (!sources.some((s) => s.agents || s.agentCoverage))
        return older("AI agent files");
    const coverage = agentCoverageText(sources);
    const cut =
        coverage.caveat ??
        (sources.some((s) => s.agentsIncomplete)
            ? "Some of these files could not be read, so issues in them may be missing."
            : sources.some((s) => s.agentsMore)
              ? "There are more than the ones listed below."
              : undefined);
    return line(
        coverage.none ? "None in this repository." : coverage.line,
        cut,
        ended,
    );
}

/** What each part of the infrastructure read covered, and what it did not. */
export function infrastructureLines(
    scan: SecurityScan,
    report: Report,
): [string, CheckedLine][] {
    const { sources } = report;
    if (!sources.length)
        return [
            [
                "Infrastructure files",
                { status: "Not checked", text: "No file was read." },
            ],
        ];
    const ended = scan.status === "completed";
    const sum = (pick: (s: Source) => number) =>
        sources.reduce((n, s) => n + pick(s), 0);
    const gaps = new Set<ReadGap>([
        ...(scan.readGaps ?? []),
        ...readGaps(report),
    ]);
    const areas = sources.map(partialAreas);
    const unread = sources.flatMap((s) => s.containerUnread ?? []);
    const terraformCut =
        areas.some((a) => a.terraform) ||
        sources.some((s) => s.terraformIncomplete);
    const containersCut = areas.some((a) => a.containers) || unread.length > 0;
    // A cause the report does not place counts against both.
    const both =
        gaps.has("files") ||
        (gaps.has("containers") && !terraformCut && !containersCut);
    const recorded = sources.some(
        (s) =>
            s.agentsScanner !== undefined ||
            s.containerFiles !== undefined ||
            s.terraformFiles !== undefined,
    );
    const containerFiles = sum((s) => s.containerFiles ?? 0);
    const containersRead = Math.max(
        containerFiles - unread.filter((p) => CONTAINER_FILE.test(p)).length,
        0,
    );
    const terraformFiles = sum((s) => s.terraformFiles ?? 0);
    return [
        ["Credentials", credentialsLine(scan, sources, ended)],
        ["AI agents and CI workflows", agentsLine(sources, ended)],
        [
            "Containers",
            recorded
                ? line(
                      containerFiles
                          ? containersRead < containerFiles
                              ? `Read ${containersRead} of ${plural(containerFiles, "Dockerfile or Compose file", "Dockerfiles and Compose files")}.`
                              : `Read ${plural(containerFiles, "Dockerfile or Compose file", "Dockerfiles and Compose files")}.`
                          : containersCut || both
                            ? ""
                            : "No Dockerfile or Compose file found.",
                      containersCut || both
                          ? "Some container or Kubernetes files were not read, so issues in them may be missing."
                          : undefined,
                      ended,
                  )
                : older("which container files it read"),
        ],
        [
            "Terraform",
            recorded
                ? line(
                      terraformFiles
                          ? `Read ${plural(terraformFiles, "file")}.`
                          : terraformCut || both
                            ? ""
                            : "No Terraform file found.",
                      terraformCut || both
                          ? "Some Terraform files were not read, so issues in them may be missing."
                          : undefined,
                      ended,
                  )
                : older("which Terraform files it read"),
        ],
        [
            "Sign-in, database and chats",
            sources.some((s) => s.safeguardRisks)
                ? line(
                      "Searched the code for a limit on sign-in attempts, for what database users may change and for chats stored unmasked. What sits only in your cloud or provider is not seen.",
                      sources.some(
                          (s) => !s.safeguardRisks || s.safeguardsUnread,
                      )
                          ? "Part of the search did not finish, so issues may be missing."
                          : undefined,
                      ended,
                  )
                : older("the protections of the sign-in and the database"),
        ],
    ];
}

/** The files a scan found and did not read, one group per cause. */
export function unreadFiles(source: Source): [string, string][] {
    const paths = source.containerUnread ?? [];
    return [
        ...(paths.length
            ? [
                  [
                      `Container and Kubernetes files not read: ${paths.length}${paths.length >= 20 ? " or more" : ""}`,
                      `Not read: ${paths.join(", ")}.`,
                  ] as [string, string],
              ]
            : []),
        ...(source.agentUnread ?? []).map((u): [string, string] => [
            agentUnreadSummary(u),
            agentUnreadPaths(u),
        ]),
    ];
}
