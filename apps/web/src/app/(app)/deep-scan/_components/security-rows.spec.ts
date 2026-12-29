import type { SecurityScan } from "@services/security-scans/types";

import {
    compareQueues,
    MAX_REPOSITORIES,
    reportSources,
} from "./security-rows";

const scan = (id: string, platform: string, analyses: string[]) =>
    ({
        uuid: id,
        status: "completed",
        hasReport: true,
        contextProfile: "repository",
        analyses,
        repository: { id, platform, host: platform },
    }) as unknown as SecurityScan;
const repositories = (count: number) =>
    Array.from({ length: count }, (_, i) =>
        scan("r" + i, "GITHUB", ["supply"]),
    );
const read = (scans: SecurityScan[]) => {
    const { sources, capped } = reportSources(scans);
    return { read: sources.map((s) => [s.scan.uuid, s.areas]), capped };
};

it("reads the newest cloud report even when newer repositories fill the limit", () => {
    const found = read([
        ...repositories(MAX_REPOSITORIES),
        scan("accounts", "cloud", ["cloud"]),
        scan("older", "cloud", ["cloud"]),
    ]);
    expect(found.read).toHaveLength(MAX_REPOSITORIES + 1);
    expect(found.read.at(-1)).toEqual(["accounts", ["cloud"]]);
    // No repository was left out.
    expect(found.capped).toBe(false);
});

it("does not count the cloud accounts as one of the repositories", () => {
    const found = read([
        scan("accounts", "cloud", ["cloud"]),
        ...repositories(MAX_REPOSITORIES),
    ]);
    expect(found.read).toHaveLength(MAX_REPOSITORIES + 1);
});

it("takes only the cloud from a repository past the limit, and says it was left out", () => {
    const found = read([
        ...repositories(MAX_REPOSITORIES),
        scan("extra", "GITHUB", ["supply", "cloud"]),
    ]);
    expect(found.read.at(-1)).toEqual(["extra", ["cloud"]]);
    expect(found.capped).toBe(true);
});

it("compares a repository with itself, not with one of another platform that shares its id", () => {
    const source = (platform: string, extra: object) => ({
        repository: { id: "1", platform, host: platform + ".example.test" },
        revision: "a",
        resources: [],
        packages: [],
        ...extra,
    });
    const risk = {
        rule: "workflow-static-cloud-key",
        severity: "high",
        path: ".github/workflows/deploy.yml",
        name: "AWS",
        provider: "aws",
    };
    const other = source("github", { agentsIncomplete: true });
    const report = (sources: object[]) => ({
        report: { sources, accounts: [] } as never,
        analyses: ["infrastructure"],
    });
    const { notCompared } = compareQueues(
        report([other, source("gitlab", {})]),
        report([other, source("gitlab", { agentRisks: [risk] })]),
        { id: "1", platform: "gitlab" },
    );
    expect(notCompared).toEqual([]);
});
