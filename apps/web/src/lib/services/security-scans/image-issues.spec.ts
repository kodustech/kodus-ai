import { digestCommand, imageIssues, imageRisk } from "./image-issues";

it("says how much each base image reference can change", () => {
    expect(imageRisk("node")).toBe("moving");
    expect(imageRisk("node:latest")).toBe("moving");
    expect(imageRisk("registry.example.com:5000/app")).toBe("moving");
    expect(imageRisk("node:24-alpine")).toBe("tag");
    expect(imageRisk("node:24@sha256:" + "a".repeat(64))).toBeUndefined();
    expect(imageRisk("scratch")).toBeUndefined();
});

it("groups unpinned images with each line that uses them, moving ones first", () => {
    const issues = imageIssues([
        {
            repository: { fullName: "acme/api" },
            resources: [
                { kind: "image", name: "node:24", path: "Dockerfile", line: 1 },
                {
                    kind: "image",
                    name: "node:24",
                    path: "worker/Dockerfile",
                    line: 3,
                },
                {
                    kind: "image",
                    name: "nginx",
                    path: "web/Dockerfile",
                    line: 1,
                },
                {
                    kind: "image",
                    name: "alpine@sha256:" + "b".repeat(64),
                    path: "Dockerfile",
                    line: 9,
                },
                { kind: "Deployment", name: "api", path: "k8s.yaml" },
            ],
        },
    ]);
    expect(issues.map((i) => [i.title, i.severity])).toEqual([
        ["nginx", "high"],
        ["node:24", "medium"],
    ]);
    expect(issues[1].resources.map((r) => r.id)).toEqual([
        "Dockerfile:1",
        "worker/Dockerfile:3",
    ]);
    expect(issues[1].resources[0].command).toBe(digestCommand("node:24"));
});

it("names the repository when the scan read more than one", () => {
    const [issue] = imageIssues([
        {
            repository: { fullName: "acme/api" },
            resources: [
                { kind: "image", name: "node", path: "Dockerfile", line: 1 },
            ],
        },
        {
            repository: { fullName: "acme/web" },
            resources: [
                { kind: "image", name: "node", path: "Dockerfile", line: 1 },
            ],
        },
    ]);
    expect(issue.resources.map((r) => r.id)).toEqual([
        "acme/api/Dockerfile:1",
        "acme/web/Dockerfile:1",
    ]);
});

it("prints the bare digest and refuses a reference that could change the command", () => {
    expect(digestCommand("nginx:1.27")).toBe(
        "docker buildx imagetools inspect 'nginx:1.27' --format '{{.Manifest.Digest}}'",
    );
    expect(digestCommand("nginx:1.27")).not.toContain("json");
    expect(digestCommand("a'; rm -rf / #")).toBeUndefined();
    expect(digestCommand("a b")).toBeUndefined();
    expect(digestCommand("a;b")).toBeUndefined();
    expect(digestCommand("a$(x)")).toBeUndefined();
});

it("puts images only Compose runs one step lower, and a manifest one back up", () => {
    const at = (path: string, name: string) => ({
        kind: "image",
        name,
        path,
        line: 2,
    });
    const issues = imageIssues([
        {
            repository: {},
            resources: [
                at("docker-compose.yml", "postgres"),
                at("compose.dev.yaml", "redis:7"),
                at("docker-compose.yml", "api:1"),
                at("k8s/api.yaml", "api:1"),
            ],
        },
    ]);
    expect(issues.map((i) => [i.title, i.severity])).toEqual([
        ["api:1", "medium"],
        ["postgres", "medium"],
        ["redis:7", "low"],
    ]);
});

it("keeps a bare name that is no stage and no official image out of Fix first", () => {
    const issues = imageIssues([
        {
            repository: { fullName: "acme/api" },
            resources: [
                {
                    kind: "image",
                    name: "sandbox",
                    path: "kit/Dockerfile",
                    line: 97,
                },
                {
                    kind: "image",
                    name: "nginx",
                    path: "web/Dockerfile",
                    line: 1,
                },
            ],
        },
    ]);
    expect(issues.map((i) => [i.title, i.severity])).toEqual([
        ["nginx", "high"],
        ["Build contexts, not images", "low"],
    ]);
    expect(issues[1].source).toContain("build context");
});
