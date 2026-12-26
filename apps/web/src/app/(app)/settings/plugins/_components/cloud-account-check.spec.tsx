/** @jest-environment jsdom */
import { placeKey } from "@libs/security-scan/domain/repository-checks";
import { kinds } from "@services/security-scans/cloud-issues";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
    within,
} from "@testing-library/react";

import {
    AccountCheckPanel,
    coverageNotes,
    emptyText,
    signedInLine,
} from "./cloud-account-check";

const mockRequest = jest.fn();
jest.mock("@services/security-scans/cloud", () => ({
    cloudRequest: (...args: unknown[]) => mockRequest(...args),
}));
const mockCopy = jest.fn();
jest.mock("src/core/utils/clipboard", () => ({
    ClipboardHelpers: { copyTextToClipboard: (t: string) => mockCopy(t) },
}));

const id = "c_" + "d".repeat(32);
const publicBucket = (bucket: string) => ({
    module: "posture",
    severity: "critical",
    title: "Bucket is public",
    resource: bucket,
    source: "S3",
    kind: "exposure",
    fix: {
        text: "Turn on Block Public Access.",
        url: "https://s3.console.aws.amazon.com/s3/buckets/" + bucket,
        command: "aws s3api put-public-access-block --bucket " + bucket,
    },
});
const bucketKey = (bucket: string) =>
    placeKey("cloud", "exposure:Bucket is public", bucket);
const cve = (n: number, resource: string) => ({
    module: "threats",
    severity: "critical",
    title: `CVE-2026-${n} - zlib`,
    resource,
    source: "Security Hub",
    detail: "Inspector",
    kind: "vulnerability",
    package: "zlib",
    fixedIn: "1.3.2",
    fix: { text: "Upgrade zlib to 1.3.2 or later, then rebuild and redeploy." },
});
let report: Record<string, unknown>;
beforeEach(() => {
    mockRequest.mockReset();
    report = {
        status: "done",
        startedAt: new Date().toISOString(),
        report: {
            checkedAt: new Date().toISOString(),
            modules: { posture: "read", threats: "read" },
            posture: { buckets: 2, checked: 2, truncated: false },
            threats: { source: "Security Hub" },
            findings: [
                publicBucket("assets"),
                publicBucket("uploads"),
                cve(1, "img-a"),
                cve(1, "img-b"),
                cve(2, "img-a"),
                {
                    module: "posture",
                    severity: "low",
                    title: "Access logging is off",
                    resource: "assets",
                    source: "S3",
                    kind: "hygiene",
                },
            ],
        },
        ignored: [],
    };
    mockRequest.mockImplementation(
        async (_team: string, { operation }: { operation: string }) =>
            operation === "report" ? report : { ignored: true },
    );
});
const renderPanel = (
    modules: ("posture" | "threats" | "governance")[] = ["posture", "threats"],
) =>
    render(
        <QueryClientProvider client={new QueryClient()}>
            <AccountCheckPanel teamId="team" connection={{ id, modules }} />
        </QueryClientProvider>,
    );

it("puts exposure first and groups one problem across resources into one issue", async () => {
    renderPanel();
    const first = await screen.findByRole("region", { name: "Issues" });
    const rows = within(first).getAllByRole("listitem");
    expect(within(rows[0]).getByText("Bucket is public")).toBeTruthy();
    expect(within(rows[0]).getByText("2 resources")).toBeTruthy();
    expect(
        within(rows[0]).getByText(/Open to anyone on the internet/),
    ).toBeTruthy();
    // One row per package: CVE-2026-1 on 2 images and CVE-2026-2 on 1 are
    // one zlib row on 2 images, with each advisory folded below it.
    const packages = screen.getByRole("region", {
        name: "Issues",
    });
    expect(
        within(packages).getByText("Known vulnerabilities in zlib"),
    ).toBeTruthy();
    expect(within(packages).queryByText("CVE-2026-1 - zlib")).toBeNull();
    expect(
        within(packages).getByText("2 advisories · 2 resources"),
    ).toBeTruthy();
    expect(
        within(packages).getByText(
            /^zlib: 2 known vulnerabilities \(CVE-2026-1, CVE-2026-2\), found on 2 resources\.$/,
        ),
    ).toBeTruthy();
    expect(
        within(packages).getByText(
            "Each of the 2 advisories, as Security Hub reports them",
        ),
    ).toBeTruthy();
    expect(within(packages).getAllByText(/fixed in 1\.3\.2/)).toHaveLength(2);
    // Sections with nothing say so, instead of disappearing.
    expect(
        screen.getByText(
            /No failed security controls of medium severity and above found in what was read/,
        ),
    ).toBeTruthy();
});

it("opens how to fix from its row, with the console link and each resource's command", async () => {
    renderPanel();
    const first = await screen.findByRole("region", { name: "Issues" });
    fireEvent.click(within(first).getByText("Bucket is public"));
    const exposed = screen.getByRole("region", { name: "Issues" });
    const link = within(exposed).getByRole("link", {
        name: /Open in the AWS console/,
    });
    expect(link.getAttribute("rel")).toBe("noopener noreferrer");
    const copy = within(exposed).getAllByRole("button", {
        name: /Copy fix command/,
    });
    expect(copy).toHaveLength(2);
    fireEvent.click(copy[1]);
    expect(mockCopy).toHaveBeenCalledWith(
        "aws s3api put-public-access-block --bucket uploads",
    );
});

it("labels a link as the AWS console only when its host is the console", async () => {
    const data = report.report as Record<string, any>;
    for (const finding of data.findings.slice(0, 2)) {
        finding.fix = {
            ...finding.fix,
            url: "https://example.com/?next=console.aws.amazon.com",
        };
    }
    renderPanel();
    const first = await screen.findByRole("region", { name: "Issues" });
    fireEvent.click(within(first).getByText("Bucket is public"));
    const exposed = screen.getByRole("region", { name: "Issues" });
    expect(
        within(exposed).queryByRole("link", {
            name: /Open in the AWS console/,
        }),
    ).toBeNull();
    expect(
        within(exposed).getByRole("link", { name: /Read the guidance/ }),
    ).toBeTruthy();
});

it("shows where a resource is declared in Terraform and says to fix it there", async () => {
    const data = report.report as Record<string, any>;
    data.findings[0] = {
        ...data.findings[0],
        code: {
            repository: "infra",
            file: "aws/s3.tf",
            line: 12,
            address: "aws_s3_bucket.assets",
        },
    };
    data.code = { files: 4, mapped: 1, partial: true };
    renderPanel();
    expect(
        await screen.findByText(/1 finding traced to Terraform/),
    ).toBeTruthy();
    expect(
        screen.getByText(
            /Some of the connection’s Terraform could not be read/,
        ),
    ).toBeTruthy();
    const first = screen.getByRole("region", { name: "Issues" });
    fireEvent.click(within(first).getByText("Bucket is public"));
    const exposed = screen.getByRole("region", { name: "Issues" });
    expect(
        within(exposed).getByText(
            /infra · aws\/s3\.tf:12 · aws_s3_bucket\.assets/,
        ),
    ).toBeTruthy();
    expect(within(exposed).getByText(/undone by the next apply/)).toBeTruthy();
});

it("keeps a form opened for another place while the first was being saved", async () => {
    renderPanel();
    const issues = await screen.findByRole("region", { name: "Issues" });
    fireEvent.click(within(issues).getByText("Bucket is public"));
    const accept = () =>
        fireEvent.click(
            within(issues).getAllByRole("button", {
                name: "Accept this place",
            })[0],
        );
    const type = (value: string) =>
        fireEvent.change(within(issues).getByLabelText("Why not act on it"), {
            target: { value },
        });
    accept();
    type("first");
    let answer!: (value: unknown) => void;
    mockRequest.mockImplementationOnce(
        () => new Promise((resolve) => (answer = resolve)),
    );
    fireEvent.click(within(issues).getByRole("button", { name: "Save" }));
    fireEvent.click(within(issues).getByRole("button", { name: "Cancel" }));
    accept();
    type("second");
    await act(async () => answer(report));
    expect(within(issues).getByDisplayValue("second")).toBeTruthy();
});

it("asks why before not acting on an issue, and lists it apart with undo", async () => {
    renderPanel();
    const exposed = await screen.findByRole("region", {
        name: "Issues",
    });
    fireEvent.click(within(exposed).getByText("Bucket is public"));
    fireEvent.click(
        within(exposed).getAllByRole("button", {
            name: "Accept this place",
        })[0],
    );
    expect(
        within(exposed).getByText("Accept this risk for this place only"),
    ).toBeTruthy();
    const save = within(exposed).getByRole("button", { name: "Save" });
    expect((save as HTMLButtonElement).disabled).toBe(true);
    report = {
        ...report,
        ignored: [
            {
                key: bucketKey("assets"),
                reason: "serves the website",
                at: new Date().toISOString(),
            },
        ],
    };
    fireEvent.change(within(exposed).getByLabelText("Why not act on it"), {
        target: { value: "serves the website" },
    });
    fireEvent.click(save);
    await screen.findByText("1 place accepted until its review date");
    expect(mockRequest).toHaveBeenCalledWith("team", {
        operation: "ignore",
        id,
        config: {
            key: bucketKey("assets"),
            reason: "serves the website",
            // Accepted for 90 days by default: then the team decides again.
            until: new Date(Date.now() + 90 * 86_400_000)
                .toISOString()
                .slice(0, 10),
        },
    });
    // Only the accepted bucket is hidden: the other one still shows.
    const bucket = within(exposed).getByText("Bucket is public").closest("li")!;
    expect(within(bucket).getByText("1 resource")).toBeTruthy();
    expect(within(bucket).queryByText("assets")).toBeNull();
    expect(screen.getByText(/: serves the website/)).toBeTruthy();
    // Undoing asks why, and only then records a revoke (nothing is deleted).
    fireEvent.click(screen.getByRole("button", { name: "Undo accepted" }));
    const revoke = await screen.findByRole("button", { name: "Revoke" });
    expect((revoke as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Why is this no longer accepted"), {
        target: { value: "fixed in the next apply" },
    });
    fireEvent.click(revoke);
    await waitFor(() =>
        expect(mockRequest).toHaveBeenLastCalledWith("team", {
            operation: "ignore",
            id,
            config: {
                key: bucketKey("assets"),
                reason: "fixed in the next apply",
                undo: true,
            },
        }),
    );
});

it("asks for a deep scan when the account was never read, with nothing to start here", async () => {
    mockRequest.mockImplementation(async () => ({ status: "none" }));
    renderPanel();
    expect(await screen.findByText(/Run a deep scan with Cloud/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Check/ })).toBeNull();
    expect(mockRequest).not.toHaveBeenCalledWith(
        "team",
        expect.objectContaining({ operation: "check" }),
    );
});

it("names what the cloud refused, and never a removed module", async () => {
    const data = report.report as Record<string, any>;
    data.modules = { posture: "read", threats: "denied", cost: "denied" };
    renderPanel();
    expect(
        await screen.findByText(/AWS refused the Security alerts read/),
    ).toBeTruthy();
    expect(screen.queryByText(/Cost/)).toBeNull();
    expect(screen.getByText(/Read by the deep scan/)).toBeTruthy();
});

it("says AWS refused the sign-in instead of blaming each module", async () => {
    report.report = {
        checkedAt: new Date().toISOString(),
        modules: {},
        findings: [],
        signIn: { error: "InvalidIdentityToken", cause: "issuer-changed" },
    };
    renderPanel();
    // One cause and one action, not an error name to look up.
    await screen.findByText(/stack trusts an older Kodus address/);
    screen.getByText(/AWS said: InvalidIdentityToken\./);
    expect(screen.queryByText(/AWS refused the .* read/)).toBeNull();
});

it("shows one state for a failed read: no stale sign-in notice and no 'Read by the deep scan', the cause with its time", async () => {
    report = {
        status: "failed",
        startedAt: new Date(Date.now() - 600_000).toISOString(),
        finishedAt: new Date(Date.now() - 300_000).toISOString(),
        failure: { cause: "expired", error: "ExpiredToken" },
        // What an older read stored beside the failure.
        report: {
            checkedAt: new Date(Date.now() - 900_000).toISOString(),
            modules: {},
            findings: [],
            signIn: { error: "ExpiredToken", cause: "expired" },
        },
        ignored: [],
    };
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/^Failed 5 min ago: /);
    expect(alert.textContent).toContain("AWS said: ExpiredToken.");
    expect(screen.queryByText(/Nothing was read:/)).toBeNull();
    expect(screen.queryByText(/Read by the deep scan/)).toBeNull();
    screen.getByText(/Not read by the deep scan\./);
});

it("prints the Kodus-side cause and the error name for a failed check", async () => {
    report = {
        status: "failed",
        startedAt: new Date().toISOString(),
        failure: {
            cause: "kodus-signer",
            error: "CloudSignerUnavailableError",
        },
        ignored: [],
    };
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/secret store did not answer/);
    expect(alert.textContent).toContain("Error: CloudSignerUnavailableError.");
    expect(alert.textContent).not.toMatch(/AWS refused/);
});

it("copies one prompt for the cloud issues picked, and only those", async () => {
    renderPanel();
    await screen.findByRole("region", { name: "Issues" });
    fireEvent.click(
        screen.getByRole("checkbox", { name: "Select Bucket is public" }),
    );
    fireEvent.click(
        screen.getByRole("checkbox", { name: "Select Access logging is off" }),
    );
    fireEvent.click(
        screen.getByRole("button", { name: /Copy prompt for 2 selected/ }),
    );
    const prompt = mockCopy.mock.calls.at(-1)![0] as string;
    expect(prompt).toMatch(/^Fix these 2 security issues/);
    expect(prompt).toContain("Bucket is public");
    expect(prompt).toContain("Access logging is off");
    expect(prompt).not.toContain("zlib");
});

it("shows account governance under account controls even without Security Hub", async () => {
    const data = report.report as Record<string, any>;
    data.modules = { posture: "read", governance: "read" };
    data.threats = undefined;
    data.findings = [
        {
            module: "governance",
            severity: "critical",
            title: "Root user has no MFA",
            resource: "root",
            source: "IAM",
            kind: "account",
            fix: { text: "Sign in as root and add an MFA device." },
        },
    ];
    renderPanel(["posture", "threats", "governance"]);
    const controls = await screen.findByRole("region", {
        name: "Issues",
    });
    expect(within(controls).getByText("Root user has no MFA")).toBeTruthy();
    // Threats were never read: no section claims there are none.
    expect(screen.queryByText(/No signs of an attack/)).toBeNull();
});

it("names a refused governance read instead of showing the account as clean", async () => {
    const data = report.report as Record<string, any>;
    data.modules = { posture: "read", governance: "denied" };
    data.threats = undefined;
    data.findings = [];
    renderPanel();
    expect(
        await screen.findByText(/AWS refused the Account access settings read/),
    ).toBeTruthy();
    expect(screen.queryByText(/No failed security controls/)).toBeNull();
});

it("says what governance checked, not that every control passed, when Security Hub was not read", async () => {
    const data = report.report as Record<string, any>;
    data.modules = { posture: "read", governance: "read" };
    data.threats = undefined;
    data.findings = [];
    renderPanel(["posture", "threats", "governance"]);
    expect(
        await screen.findByText(
            "Nothing found in Account access settings. Security alerts not read.",
        ),
    ).toBeTruthy();
    expect(screen.queryByText(/No failed security controls/)).toBeNull();
});

it("shows Google Cloud governance, exposure included, and names Google Cloud when it refuses", async () => {
    const data = report.report as Record<string, any>;
    data.modules = { governance: "read" };
    data.threats = undefined;
    data.posture = undefined;
    data.findings = [
        {
            module: "governance",
            severity: "critical",
            title: "Firewall opens SSH or RDP to the internet",
            resource: "allow-ssh",
            source: "Google Cloud",
            kind: "exposure",
        },
    ];
    const { unmount } = render(
        <QueryClientProvider client={new QueryClient()}>
            <AccountCheckPanel
                teamId="team"
                connection={{
                    id,
                    provider: "gcp",
                    modules: ["posture", "governance"],
                }}
            />
        </QueryClientProvider>,
    );
    const exposed = await screen.findByRole("region", {
        name: "Issues",
    });
    expect(
        within(exposed).getByText("Firewall opens SSH or RDP to the internet"),
    ).toBeTruthy();
    // Storage is not part of this read on Google Cloud: no "not read" for it.
    expect(screen.queryByText(/Storage settings not read/)).toBeNull();
    // It says where storage is checked instead of leaving it out in silence.
    expect(screen.getByText("Not in this read")).toBeTruthy();
    expect(
        screen.getByText(/in scans that include Infrastructure/),
    ).toBeTruthy();
    unmount();

    data.modules = { governance: "denied" };
    data.findings = [];
    render(
        <QueryClientProvider client={new QueryClient()}>
            <AccountCheckPanel
                teamId="team"
                connection={{ id, provider: "gcp", modules: ["governance"] }}
            />
        </QueryClientProvider>,
    );
    expect(
        await screen.findByText(
            /Google Cloud refused the Account access settings read/,
        ),
    ).toBeTruthy();
});

it("brings an accepted risk back once its review date passed", async () => {
    report = {
        ...report,
        ignored: [
            {
                key: bucketKey("assets"),
                reason: "serves the website",
                at: new Date().toISOString(),
                until: "2026-01-31T23:59:59.999Z",
                expired: true,
            },
        ],
    };
    renderPanel();
    const exposed = await screen.findByRole("region", {
        name: "Issues",
    });
    expect(within(exposed).getByText("Bucket is public")).toBeTruthy();
    expect(
        screen.getByText(/1 accepted place passed its review date/),
    ).toBeTruthy();
    expect(screen.queryByText(/Not acted on/)).toBeNull();
});

it("a mark that names the whole title hides nothing and is listed to review, then becomes one mark per place", async () => {
    report = {
        ...report,
        ignored: [
            {
                key: "exposure:Bucket is public",
                reason: "serves the website",
                by: "ana@x.io",
                at: new Date().toISOString(),
                until: "2099-01-31T23:59:59.999Z",
            },
        ],
    };
    renderPanel();
    const exposed = await screen.findByRole("region", {
        name: "Issues",
    });
    // Both buckets are still shown.
    expect(within(exposed).getByText("2 resources")).toBeTruthy();
    expect(
        screen.getByText("Needs review (accepted before places were tracked)"),
    ).toBeTruthy();
    fireEvent.click(
        screen.getByRole("button", {
            name: "Accept the 2 places in the latest scan with the same reason",
        }),
    );
    await waitFor(() =>
        expect(mockRequest).toHaveBeenCalledWith("team", {
            operation: "ignore",
            id,
            config: {
                key: bucketKey("uploads"),
                reason: "serves the website",
                until: "2099-01-31",
            },
        }),
    );
    await waitFor(() =>
        expect(mockRequest).toHaveBeenCalledWith("team", {
            operation: "ignore",
            id,
            config: {
                key: "exposure:Bucket is public",
                reason: "Replaced by one acceptance per place.",
                undo: true,
            },
        }),
    );
    expect(mockRequest).toHaveBeenCalledWith("team", {
        operation: "ignore",
        id,
        config: expect.objectContaining({ key: bucketKey("assets") }),
    });
});

describe("emptyText and coverageNotes", () => {
    const base = {
        modules: { posture: "read", threats: "read" },
    } as const;
    it("says what was read and the filter, never a bare claim", () => {
        const report = {
            ...base,
            region: "eu-west-1",
            posture: {
                buckets: 52,
                checked: 41,
                notRead: 11,
                truncated: false,
            },
            threats: {
                source: "Security Hub" as const,
                pages: 2,
            },
        };
        const text = emptyText("exposure", report);
        expect(text).toContain("41 of 52 buckets");
        expect(text).toContain("region eu-west-1");
        expect(emptyText("threat", report)).toBe(
            "No signs of an attack found in what was read: Security Hub findings of medium severity and above, active and not yet reviewed, region eu-west-1 (2 pages read).",
        );
        expect(emptyText("hygiene", report)).toBe(
            "Versioning, encryption and access logs are on in the 41 of 52 buckets read.",
        );
        for (const kind of kinds)
            expect(emptyText(kind, report)).not.toMatch(
                /Nothing exposed to anyone/,
            );
    });
    it("takes the region from the connection for older reports", () => {
        expect(
            emptyText("vulnerability", base, { region: "us-east-2" }),
        ).toContain("region us-east-2");
    });
    it("says how many buckets were not read, and why", () => {
        const posture = (over: object) => ({
            region: "eu-west-1",
            posture: {
                buckets: 52,
                checked: 41,
                notRead: 11,
                leftOut: 0,
                truncated: false,
                ...over,
            },
        });
        expect(coverageNotes(posture({ deniedChecks: ["policy"] }))).toEqual([
            "41 of 52 buckets read, 11 not readable. Not readable: the role was denied public access status.",
        ]);
        expect(
            coverageNotes(
                posture({ buckets: 100, notRead: 59, timedOut: true }),
            ),
        ).toEqual([
            "41 of 100 buckets read before the time limit. 59 were not read.",
        ]);
        expect(
            coverageNotes(
                posture({
                    buckets: 240,
                    checked: 100,
                    notRead: 0,
                    leftOut: 140,
                }),
            ),
        ).toEqual(["100 of 240 buckets read (limit 100). 140 were not read."]);
        expect(
            coverageNotes({
                region: "eu-west-1",
                threats: { source: "Security Hub", capped: true },
            }),
        ).toEqual([
            'The first 500 from Security Hub in eu-west-1, medium severity and above. There are more, so a count with a "+" is a minimum.',
        ]);
    });
});

it("shows the detail and the agent prompt of an IAM account setting, not a product name", async () => {
    const data = report.report as Record<string, any>;
    data.modules = { posture: "read", threats: "read", governance: "read" };
    data.findings = [
        {
            module: "governance",
            severity: "critical",
            title: "Root user has no MFA",
            resource: "root",
            source: "IAM",
            detail: "The root user can do anything. CIS AWS 1.5.",
            kind: "account",
            fix: { text: "Add an MFA device." },
        },
        {
            module: "threats",
            severity: "medium",
            title: "Hardware MFA for root",
            resource: "acct",
            source: "Security Hub",
            detail: "ProductNoiseName",
            kind: "account",
            fix: { text: "Add one." },
        },
    ];
    renderPanel(["posture", "threats", "governance"]);
    const controls = await screen.findByRole("region", {
        name: "Issues",
    });
    expect(within(controls).getByText(/CIS AWS 1\.5/)).toBeTruthy();
    expect(within(controls).queryByText("ProductNoiseName")).toBeNull();
    expect(
        within(controls).getAllByRole("button", {
            name: "Copy prompt for your agent",
        }),
    ).toHaveLength(2);
});

it("leads a refusal with 'tried to sign in' and a later failure with 'signed in'", () => {
    const signed = { issuer: "https://a.example/i", roleArn: "arn:role" };
    expect(signedInLine(signed, "token-rejected")).toBe(
        "Kodus tried to sign in as https://a.example/i to arn:role. ",
    );
    expect(signedInLine(signed, "all-modules-denied")).toBe(
        "Kodus signed in as https://a.example/i to arn:role. ",
    );
    expect(signedInLine(undefined, "token-rejected")).toBe("");
});

describe("grouped cloud findings", () => {
    const control = (resource: string, over: object = {}) => ({
        module: "threats",
        severity: "medium",
        title: "Secrets Manager secrets should have automatic rotation enabled",
        resource,
        source: "Security Hub",
        detail: "Security Hub",
        kind: "account",
        fix: {
            text: "To remediate, rotate the secret and remove the old version.",
        },
        ...over,
    });

    it("shows one row per check with its resource count, not one row per finding", async () => {
        const data = report.report as Record<string, any>;
        data.findings = Array.from({ length: 70 }, (_, n) =>
            control("secret-" + n),
        );
        renderPanel();
        const controls = await screen.findByRole("region", {
            name: "Issues",
        });
        // The old view listed each finding: 70 rows of the same title.
        expect(
            within(controls).getAllByText(
                "Secrets Manager secrets should have automatic rotation enabled",
            ),
        ).toHaveLength(1);
        expect(within(controls).getByText("70 resources")).toBeTruthy();
        expect(within(controls).getByText("1 issue")).toBeTruthy();
        // The resources stay one click away, 20 at a time.
        expect(within(controls).getAllByText(/^secret-\d+$/)).toHaveLength(20);
        fireEvent.click(
            within(controls).getByRole("button", { name: "Show all 70" }),
        );
        expect(within(controls).getAllByText(/^secret-\d+$/)).toHaveLength(70);
    });

    it("says a count from a capped read is a floor, words the first step, and keeps AWS's text apart", async () => {
        const data = report.report as Record<string, any>;
        data.threats = { source: "Security Hub", pages: 10, capped: true };
        data.findings = [control("secret-a"), control("secret-b")];
        renderPanel();
        const controls = await screen.findByRole("region", {
            name: "Issues",
        });
        expect(within(controls).getByText("2+ resources")).toBeTruthy();
        expect(
            within(controls).getByText(
                /These secrets keep the same value until someone changes it by hand/,
            ),
        ).toBeTruthy();
        expect(within(controls).getByText("First step")).toBeTruthy();
        expect(
            within(controls).getByText(
                /Check which apps read each secret\. If they fetch it at run time, turn on automatic rotation/,
            ),
        ).toBeTruthy();
        // Security Hub's own words stay, labelled as theirs.
        expect(
            within(controls).getByText("Security Hub’s own recommendation"),
        ).toBeTruthy();
        expect(
            within(controls).getByText(
                "To remediate, rotate the secret and remove the old version.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByText(/a count with a "\+" is a minimum/),
        ).toBeTruthy();
    });

    it("orders the issues by exposure, then the root user, then severity and count, with the reason", async () => {
        const data = report.report as Record<string, any>;
        data.modules = { posture: "read", threats: "read", governance: "read" };
        data.findings = [
            cve(9, "img-a"),
            control("sg-1", {
                severity: "high",
                title: "EC2 instances should not have a public IPv4 address",
            }),
            {
                module: "governance",
                severity: "critical",
                title: "Root user has no MFA",
                resource: "root",
                source: "IAM",
                kind: "account",
            },
            publicBucket("assets"),
        ];
        renderPanel(["posture", "threats", "governance"]);
        const first = await screen.findByRole("region", { name: "Issues" });
        const rows = [
            ...first.querySelectorAll<HTMLElement>(":scope > ul > li"),
        ];
        expect(
            rows.map((r) => r.querySelector("span.font-medium")?.textContent),
        ).toEqual([
            "Bucket is public",
            "Root user has no MFA",
            "EC2 instances should not have a public IPv4 address",
            "Known vulnerabilities in zlib",
        ]);
        expect(
            within(rows[2]).getByText(
                /Security Hub reports it may be open to the internet\. Kodus did not confirm it/,
            ),
        ).toBeTruthy();
        expect(
            within(rows[3]).getByText(/Rated critical by Security Hub/),
        ).toBeTruthy();
    });

    it("keeps a module that was not read as not read, never clean", async () => {
        const data = report.report as Record<string, any>;
        data.modules = { posture: "read", threats: "failed" };
        data.findings = [];
        renderPanel();
        expect(await screen.findByText(/Failed: Security alerts/)).toBeTruthy();
        expect(screen.queryByText(/No known vulnerabilities/)).toBeNull();
    });

    it("says an accepted place of a package row covers every advisory of that package there", async () => {
        renderPanel();
        const packages = await screen.findByRole("region", {
            name: "Issues",
        });
        const zlib = within(packages)
            .getByText("Known vulnerabilities in zlib")
            .closest("li")!;
        fireEvent.click(
            within(zlib).getAllByRole("button", {
                name: "Accept this place",
            })[0],
        );
        expect(
            within(packages).getByText(
                /^This place is hidden for zlib until the review date, with every advisory of it, including any found there later\. A new place still shows up\.$/,
            ),
        ).toBeTruthy();
    });
});

it("filters the one list by kind, and says apart what it looked for and did not find", async () => {
    renderPanel();
    const list = await screen.findByRole("region", { name: "Issues" });
    expect(within(list).getByText("Access logging is off")).toBeTruthy();
    fireEvent.click(
        within(list).getByRole("button", { name: /^Vulnerable packages/ }),
    );
    expect(within(list).queryByText("Access logging is off")).toBeNull();
    expect(
        within(list).getByText("Known vulnerabilities in zlib"),
    ).toBeTruthy();
    const none = screen.getByRole("region", { name: "Nothing found" });
    expect(within(none).getByText(/No signs of an attack found/)).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Fix first" })).toBeNull();
});

it("never says Checked of a read that was cut", async () => {
    const data = report.report as Record<string, any>;
    data.posture = { buckets: 5, checked: 3, truncated: false };
    data.threats = { source: "none" };
    renderPanel();
    const rows = within(
        await screen.findByRole("list", { name: "What was checked" }),
    ).getAllByRole("listitem");
    expect(rows[0].textContent).toBe(
        "Storage settingsPartly checked3 of 5 buckets",
    );
    expect(rows[1].textContent).toBe("Security alertsNot checked");
});
