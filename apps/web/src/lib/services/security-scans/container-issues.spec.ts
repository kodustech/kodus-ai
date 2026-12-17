import { containerIssues } from "./container-issues";

it("groups container risks by rule, worst first, with place and our facts", () => {
    const issues = containerIssues([
        {
            repository: { fullName: "acme/api" },
            packages: [],
            resources: [],
            containerRisks: [
                {
                    rule: "container-no-limits",
                    severity: "low",
                    path: "k8s/api.yaml",
                    line: 20,
                    name: "Deployment/api",
                    facts: ["container web"],
                },
                {
                    rule: "container-privileged",
                    severity: "high",
                    path: "docker-compose.yml",
                    line: 4,
                    name: "api",
                },
                {
                    rule: "not-a-rule",
                    severity: "critical",
                    path: "x",
                },
            ],
        } as any,
    ]);
    expect(issues.map((i) => [i.key, i.severity, i.kind])).toEqual([
        ["container:container-privileged", "high", "hygiene"],
        ["container:container-no-limits", "low", "hygiene"],
    ]);
    expect(issues[1].resources).toEqual([
        {
            id: "k8s/api.yaml:20",
            title: "Container has no memory limit",
            note: "Deployment/api · container web",
        },
    ]);
});
