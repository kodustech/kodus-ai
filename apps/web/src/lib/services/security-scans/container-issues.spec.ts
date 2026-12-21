import { fixPrompt } from "./agent-prompt";
import { containerIssues, secretIssues } from "./container-issues";
import { standardUrl } from "./image-issues";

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
            key: "place:container:container-no-limits:k8s/api.yaml#Deployment/api",
            title: "Container has no memory limit",
            note: "Deployment/api · container web",
        },
    ]);
});

it("tags each check with the public weakness IDs it is an instance of, and the prompt names them", () => {
    const issues = [
        ...containerIssues([
            {
                repository: { fullName: "acme/api" },
                resources: [],
                containerRisks: [
                    {
                        rule: "container-privileged",
                        severity: "high",
                        path: "docker-compose.yml",
                        line: 4,
                        name: "api",
                    },
                ],
            },
        ]),
        ...secretIssues([
            {
                repository: { fullName: "acme/api" },
                resources: [],
                secretRisks: [
                    {
                        rule: "repository-secret",
                        severity: "high",
                        path: "src/config.ts",
                        line: 3,
                        name: "database URL with a password",
                    },
                ],
            },
        ]),
    ];
    expect(issues.map((i) => i.standards)).toEqual([["CWE-250"], ["CWE-798"]]);
    expect(standardUrl("CWE-798")).toBe(
        "https://cwe.mitre.org/data/definitions/798.html",
    );
    expect(standardUrl("LLM01:2025")).toBe(
        "https://genai.owasp.org/llm-top-10/",
    );
    expect(standardUrl("javascript:alert(1)")).toBeUndefined();
    expect(fixPrompt(issues)).toContain("weakness: CWE-250");
});
