import { fixFirst, groupIssues } from "./cloud-issues";

it("groups findings of a check made before kinds were kept", () => {
    const issues = groupIssues([
        {
            module: "posture",
            severity: "critical",
            title: "Bucket is public",
            resource: "a",
            source: "S3",
        },
        {
            module: "posture",
            severity: "medium",
            title: "Versioning is off",
            resource: "a",
            source: "S3",
        },
        {
            module: "threats",
            severity: "critical",
            title: "CVE-2026-1 - zlib",
            resource: "i1",
            source: "Security Hub",
            detail: "Inspector",
        },
        {
            module: "threats",
            severity: "high",
            title: "CVE-2026-2 - zlib",
            resource: "i2",
            source: "Security Hub",
            detail: "Inspector",
        },
        {
            module: "threats",
            severity: "critical",
            title: "Hardware MFA should be enabled for the root user",
            resource: "acct",
            source: "Security Hub",
            detail: "Security Hub",
        },
        {
            module: "cost",
            severity: "low",
            title: "Cost anomaly: AWS WAF",
            resource: "account",
            source: "Cost Explorer",
            impact: 0.5,
        },
        {
            module: "cost",
            severity: "low",
            title: "Cost anomaly: AWS WAF",
            resource: "account",
            source: "Cost Explorer",
            impact: 0.25,
        },
    ]);
    expect(issues.map((i) => [i.kind, i.title, i.resources.length])).toEqual([
        ["exposure", "Bucket is public", 1],
        ["account", "Hardware MFA should be enabled for the root user", 1],
        ["vulnerability", "zlib", 2],
        ["hygiene", "Versioning is off", 1],
        ["cost", "Cost anomaly: AWS WAF", 1],
    ]);
    expect(issues.find((i) => i.kind === "cost")?.impact).toBe(0.75);
    expect(fixFirst(issues).map((i) => i.title)).toEqual([
        "Bucket is public",
        "Hardware MFA should be enabled for the root user",
    ]);
});
