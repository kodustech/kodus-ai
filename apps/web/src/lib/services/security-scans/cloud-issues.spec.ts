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
        // Stored before the cost module was removed: dropped.
        {
            module: "cost",
            severity: "low",
            title: "Cost anomaly: AWS WAF",
            resource: "account",
            source: "Cost Explorer",
        } as never,
        {
            module: "threats",
            severity: "low",
            title: "Cost anomaly: Amazon EC2",
            resource: "account",
            source: "Cost Explorer",
            kind: "cost",
        } as never,
    ]);
    expect(issues.map((i) => [i.kind, i.title, i.resources.length])).toEqual([
        ["exposure", "Bucket is public", 1],
        ["account", "Hardware MFA should be enabled for the root user", 1],
        ["vulnerability", "zlib", 2],
        ["hygiene", "Versioning is off", 1],
    ]);
    expect(fixFirst(issues).map((i) => i.title)).toEqual([
        "Bucket is public",
        "Hardware MFA should be enabled for the root user",
    ]);
});

it("shows a stored Security Hub exposure as an account control, and keeps a public bucket exposed", () => {
    const issues = groupIssues([
        {
            module: "threats",
            severity: "medium",
            title: "S3 buckets should block public access",
            resource: "arn:aws:s3:::b",
            source: "Security Hub",
            detail: "Security Hub",
            kind: "exposure",
        },
        {
            module: "posture",
            severity: "critical",
            title: "Bucket is public",
            resource: "a",
            source: "S3",
            kind: "exposure",
        },
    ]);
    const control = issues.find((i) => i.title.startsWith("S3 buckets"));
    expect(control?.kind).toBe("account");
    expect(fixFirst(issues).map((i) => i.title)).toEqual(["Bucket is public"]);
    expect(
        groupIssues([
            {
                module: "posture",
                severity: "critical",
                title: "Bucket is public",
                resource: "a",
                source: "S3",
            },
        ])[0].kind,
    ).toBe("exposure");
});

it("reads a grouped bucket finding as one place per bucket, with the marks the per-bucket rows had", () => {
    const finding = (over: object) =>
        ({
            module: "posture",
            severity: "medium",
            kind: "hygiene",
            title: "Versioning is off",
            source: "S3",
            ...over,
        }) as never;
    const [grouped] = groupIssues([
        finding({ resource: "2 buckets", resources: ["a", "b"] }),
    ]);
    const [old] = groupIssues([
        finding({ resource: "a" }),
        finding({ resource: "b" }),
    ]);
    expect(grouped.resources.map((r) => r.id)).toEqual(["a", "b"]);
    expect(grouped.key).toBe(old.key);
    expect(grouped.resources.map((r) => r.key)).toEqual(
        old.resources.map((r) => r.key),
    );
});

it("gives each place of a grouped versioning line its own command, and none for an odd name", () => {
    const [issue] = groupIssues([
        {
            module: "posture",
            severity: "medium",
            kind: "hygiene",
            title: "Versioning is off",
            source: "S3",
            resource: "3 buckets",
            resources: ["acme-assets", "acme-logs", "x; rm -rf"],
        } as never,
    ]);
    expect(issue.resources[0].command).toContain("--bucket acme-assets ");
    expect(issue.resources[1].command).toContain("--bucket acme-logs ");
    expect(issue.resources[1].then).toContain("--bucket acme-logs ");
    expect(issue.resources[2].command).toBeUndefined();
});
