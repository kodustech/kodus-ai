import { findUnconditionalOrders } from "@libs/security-scan/domain/advice-guard";
import { placeKey } from "@libs/security-scan/domain/repository-checks";

import { acceptedView } from "./accepted-view";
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
        // Both critical: the account setting comes before the package.
        ["account", "Hardware MFA should be enabled for the root user", 1],
        ["vulnerability", "zlib", 2],
        ["hygiene", "Versioning is off", 1],
    ]);
    expect(fixFirst(issues).map((i) => i.title)).toEqual([
        "Bucket is public",
        "Hardware MFA should be enabled for the root user",
        "zlib",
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
    // A Security Hub control is flagged, never called confirmed: it follows
    // the bucket Kodus read as public, with its own reason.
    expect(fixFirst(issues).map((i) => i.title)).toEqual([
        "Bucket is public",
        "S3 buckets should block public access",
    ]);
    expect(issues[0].reason).toBe("Open to anyone on the internet");
    expect(control?.reason).toMatch(/Kodus did not confirm it/);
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

describe("one row per check", () => {
    const hub = (over: object) =>
        ({
            module: "threats",
            severity: "medium",
            source: "Security Hub",
            detail: "Security Hub",
            kind: "account",
            title: "ECR repositories should have at least one lifecycle policy configured",
            resource: "repo",
            ...over,
        }) as never;
    const zlib = (cve: string, resource: string, severity = "critical") =>
        ({
            module: "threats",
            severity,
            title: `${cve} - zlib`,
            resource,
            source: "Security Hub",
            detail: "Inspector",
            kind: "vulnerability",
            package: "zlib",
            fixedIn: "1.3.2",
        }) as never;

    it("turns many findings of one check into one issue, where the old view listed each", () => {
        const findings = Array.from({ length: 34 }, (_, n) =>
            hub({ resource: "repo-" + n }),
        );
        const issues = groupIssues(findings);
        expect(findings).toHaveLength(34);
        expect(issues).toHaveLength(1);
        expect(issues[0].resources).toHaveLength(34);
    });

    it("makes one row of several CVEs on one package, with the worst severity and the CVE list", () => {
        const issues = groupIssues([
            zlib("CVE-2026-1", "img-a", "medium"),
            zlib("CVE-2026-1", "img-b", "medium"),
            zlib("CVE-2026-2", "img-a", "critical"),
            zlib("CVE-2026-3", "img-c", "low"),
        ]);
        expect(issues).toHaveLength(1);
        const [row] = issues;
        expect(row.key).toBe("vulnerability:zlib");
        expect(row.title).toBe("zlib");
        expect(row.severity).toBe("critical");
        expect(
            row.advisories?.map((a) => [a.id, a.severity, a.resources]),
        ).toEqual([
            ["CVE-2026-2", "critical", 1],
            ["CVE-2026-1", "medium", 2],
            ["CVE-2026-3", "low", 1],
        ]);
        // A resource is one place, whatever number of advisories it carries.
        expect(row.resources.map((r) => [r.id, r.note])).toEqual([
            ["img-a", "CVE-2026-1, CVE-2026-2"],
            ["img-b", "CVE-2026-1"],
            ["img-c", "CVE-2026-3"],
        ]);
        expect(row.meaning).toBe(
            "zlib: 3 known vulnerabilities (CVE-2026-2, CVE-2026-1, CVE-2026-3), found on 3 resources.",
        );
        expect(row.step).toBe(
            "Upgrade zlib to a version that fixes these, in the images or hosts listed, then rebuild and redeploy. Kodus did not check which version each one runs.",
        );
        // Each advisory has its own fixed version: the row names none.
        expect(row.fixedIn).toBeUndefined();
        expect(row.resources[0].key).toBe(
            placeKey("cloud", "vulnerability:zlib", "img-a"),
        );
    });

    it("names a fixed version only when every finding of the one advisory agrees", () => {
        const at = (resource: string, fixedIn?: string) => ({
            ...(zlib("CVE-2026-1", resource) as object),
            fixedIn,
        });
        const [same] = groupIssues([
            at("img-a", "1.3.2"),
            at("img-b", "1.3.2"),
        ] as never);
        expect(same.fixedIn).toBe("1.3.2");
        expect(same.step).toBe(
            "Upgrade zlib to 1.3.2 or later in the images or hosts listed, then rebuild and redeploy.",
        );
        const [differs] = groupIssues([
            at("img-a", "1.3.2"),
            at("img-b", "1.2.13-r1"),
        ] as never);
        expect(differs.fixedIn).toBeUndefined();
        expect(differs.advisories?.[0].fixedVersions).toEqual([
            "1.3.2",
            "1.2.13-r1",
        ]);
        expect(differs.step).toBe(
            "Upgrade zlib to a version that fixes these, in the images or hosts listed, then rebuild and redeploy. Kodus did not check which version each one runs.",
        );
    });

    it("keys Platform End Of Life by its package, as the marks were, and words it by its title", () => {
        const eol = (resource: string) =>
            ({
                module: "threats",
                severity: "critical",
                title: "Platform End Of Life",
                resource,
                source: "Security Hub",
                detail: "Inspector",
                kind: "vulnerability",
                package: "AMAZON_LINUX_2",
            }) as never;
        const [row] = groupIssues([eol("host-a"), eol("host-b")]);
        expect(row.key).toBe("vulnerability:AMAZON_LINUX_2");
        expect(row.title).toBe("Platform End Of Life");
        expect(row.advisories).toBeUndefined();
        expect(row.resources[0].key).toBe(
            placeKey("cloud", "vulnerability:AMAZON_LINUX_2", "host-a"),
        );
        expect(row.meaning).toBe(
            "The operating system or runtime in these images, functions or hosts no longer gets security fixes.",
        );
    });

    it("hides a package row again with the marks made when the package was one row", () => {
        const issues = groupIssues([
            zlib("CVE-2026-1", "img-a"),
            zlib("CVE-2026-1", "img-b"),
            zlib("CVE-2026-2", "img-a"),
        ]);
        const at = "2026-01-01T00:00:00.000Z";
        const placeMark = (id: string) => ({
            key: placeKey("cloud", "vulnerability:zlib", id),
            reason: "rebuilt next sprint",
            at,
        });
        // A place accepted on the package covers every advisory on it.
        const one = acceptedView(issues, [placeMark("img-a")]);
        expect(
            one.issues.map((i) => [i.title, i.resources.map((r) => r.id)]),
        ).toEqual([["zlib", ["img-b"]]]);
        expect(one.hidden).toBe(1);
        const both = acceptedView(issues, [
            placeMark("img-a"),
            placeMark("img-b"),
        ]);
        expect(both.issues).toEqual([]);
        expect(both.hidden).toBe(2);
        // A mark of the whole package, made before places were kept, names
        // this row again: it is listed to review against it.
        const broad = acceptedView(issues, [
            { key: "vulnerability:zlib", reason: "accepted", at },
        ]);
        expect(broad.needsReview.map((r) => r.issue.key)).toEqual([
            "vulnerability:zlib",
        ]);
        expect(broad.needsReview[0].keys).toEqual([
            placeKey("cloud", "vulnerability:zlib", "img-a"),
            placeKey("cloud", "vulnerability:zlib", "img-b"),
        ]);
    });

    it("never lowers the severity Security Hub gave: the group shows its worst", () => {
        const [issue] = groupIssues([
            zlib("CVE-2026-1", "img-a", "medium"),
            zlib("CVE-2026-1", "img-b", "critical"),
            zlib("CVE-2026-1", "img-c", "high"),
        ]);
        expect(issue.severity).toBe("critical");
    });

    it("marks counts of a capped Security Hub read, and of buckets left out, as a floor", () => {
        const bucket = {
            module: "posture",
            severity: "medium",
            kind: "hygiene",
            title: "Versioning is off",
            source: "S3",
            resource: "b1",
        } as never;
        const capped = groupIssues([hub({}), bucket], {
            threats: { capped: true },
            posture: { truncated: false, notRead: 0, leftOut: 0 },
        });
        expect(capped.find((i) => i.origin === "Security Hub")?.floor).toBe(
            true,
        );
        expect(capped.find((i) => i.origin === "S3")?.floor).toBeUndefined();
        const cut = groupIssues([bucket], {
            posture: { truncated: true, notRead: 0, leftOut: 40 },
        });
        expect(cut[0].floor).toBe(true);
        expect(groupIssues([hub({})])[0].floor).toBeUndefined();
    });

    it("words every group with a meaning and a first step that orders nothing destructive without a condition", () => {
        const issues = groupIssues([
            hub({}),
            hub({ title: "Remove unused Secrets Manager secrets" }),
            hub({
                title: "Application load balancer should be configured to drop invalid http headers",
            }),
            zlib("CVE-2026-3", "img-a"),
            {
                module: "threats",
                severity: "critical",
                title: "CVE-2026-4 - openssl",
                resource: "img-a",
                source: "Security Hub",
                detail: "Inspector",
                kind: "vulnerability",
                package: "openssl",
            } as never,
        ]);
        for (const issue of issues) {
            expect(issue.meaning).toBeTruthy();
            expect(issue.step).toBeTruthy();
            expect(findUnconditionalOrders(issue.meaning!)).toEqual([]);
            expect(findUnconditionalOrders(issue.step!)).toEqual([]);
        }
        const unused = issues.find((i) => i.title.startsWith("Remove unused"));
        expect(unused?.step).toBe(
            "Check in CloudTrail whether anything still reads each secret. If nothing does, delete it.",
        );
    });
});
