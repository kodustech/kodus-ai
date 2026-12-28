import { MAX_REPOSITORIES, reportSources } from "./security-rows";

it("keeps the cloud report of a repository past the cap", () => {
    const scan = (n: number, analyses: string[]) =>
        ({
            uuid: `scan-${n}`,
            status: "completed",
            contextProfile: "production",
            analyses,
            createdAt: "2026-12-01",
            repository: {
                id: String(n),
                platform: "GITHUB",
                host: "github.com",
            },
            applicationReport: { sources: [] },
            hasReport: true,
        }) as any;
    const { sources, capped } = reportSources([
        ...Array.from({ length: MAX_REPOSITORIES }, (_, n) =>
            scan(n, ["supply"]),
        ),
        scan(99, ["cloud", "supply"]),
    ]);

    expect(sources.at(-1)).toMatchObject({
        scan: { uuid: "scan-99" },
        areas: ["cloud"],
    });
    expect(capped).toBe(true);
});
