/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { ContainerChecks, ImageChecks, SecretChecks } from "./image-checks";

const mockCopy = jest.fn();
jest.mock("src/core/utils/clipboard", () => ({
    ClipboardHelpers: { copyTextToClipboard: (t: string) => mockCopy(t) },
}));

const source = (resources: object[]) =>
    ({
        repository: { id: "1", fullName: "acme/api" },
        packages: [],
        resources,
        partial: false,
    }) as never;

it("puts moving base images first, with the line and the digest command", () => {
    render(
        <ImageChecks
            sources={[
                source([
                    {
                        kind: "image",
                        name: "nginx",
                        path: "web/Dockerfile",
                        line: 2,
                    },
                    {
                        kind: "image",
                        name: "node:24",
                        path: "Dockerfile",
                        line: 1,
                    },
                ]),
            ]}
        />,
    );
    expect(screen.getByText("2 not pinned to a digest")).toBeTruthy();
    const fixFirst = screen.getByRole("region", { name: "Fix first" });
    expect(fixFirst.textContent).toContain("nginx");
    expect(fixFirst.textContent).not.toContain("node:24");
    fireEvent.click(screen.getByRole("button", { name: "How to fix" }));
    expect(screen.getByText("web/Dockerfile:2")).toBeTruthy();
    // The first issue is the moving image.
    fireEvent.click(
        screen.getAllByRole("button", { name: "Copy digest command" })[0],
    );
    expect(mockCopy).toHaveBeenCalledWith(
        "docker buildx imagetools inspect 'nginx' --format '{{json .Manifest.Digest}}'",
    );
    // Nothing is recorded to ignore an image by.
    expect(screen.queryByText("Don’t act on this")).toBeNull();
});

it("says so when every image is pinned, and shows nothing without images", () => {
    const { rerender, container } = render(
        <ImageChecks
            sources={[
                source([
                    {
                        kind: "image",
                        name: "node@sha256:" + "a".repeat(64),
                        path: "Dockerfile",
                        line: 1,
                    },
                ]),
            ]}
        />,
    );
    expect(screen.getByText("All pinned to a digest")).toBeTruthy();
    rerender(
        <ImageChecks
            sources={[
                source([{ kind: "Service", name: "api", path: "k8s.yaml" }]),
            ]}
        />,
    );
    expect(container.textContent).toBe("");
});

it("copies one prompt for the issues picked, and only those", () => {
    mockCopy.mockClear();
    render(
        <ContainerChecks
            sources={[
                {
                    ...(source([]) as object),
                    containerRisks: [
                        {
                            rule: "container-privileged",
                            severity: "high",
                            path: "compose.yml",
                            line: 4,
                            name: "api",
                        },
                        {
                            rule: "container-no-limits",
                            severity: "low",
                            path: "k8s/api.yaml",
                            line: 9,
                        },
                        {
                            rule: "dockerfile-add-url",
                            severity: "low",
                            path: "Dockerfile",
                            line: 3,
                        },
                    ],
                } as never,
            ]}
        />,
    );
    const copy = screen.getByRole("button", {
        name: /Select issues to copy one prompt/,
    }) as HTMLButtonElement;
    expect(copy.disabled).toBe(true);
    fireEvent.click(screen.getByLabelText("Select Container runs privileged"));
    fireEvent.click(
        screen.getByLabelText("Select ADD fetches a URL without a checksum"),
    );
    fireEvent.click(
        screen.getByRole("button", { name: /Copy prompt for 2 selected/ }),
    );
    const prompt = mockCopy.mock.calls[0][0] as string;
    expect(prompt).toMatch(/^Fix these 2 security issues/);
    expect(prompt).toContain("compose.yml:4");
    expect(prompt).toContain("Dockerfile:3");
    expect(prompt).not.toContain("k8s/api.yaml");
});

it("says when the repository has more credential places than the list, and keeps test files out of Fix first", () => {
    const risk = (path: string, severity: "high" | "medium") => ({
        rule: "repository-secret",
        severity,
        path,
        line: 1,
        facts: ["GitHub token"],
    });
    render(
        <SecretChecks
            sources={[
                {
                    ...(source([]) as object),
                    secretRisks: [
                        risk("src/config.ts", "high"),
                        risk("internal/a_test.go", "medium"),
                    ],
                    secretsMore: true,
                } as never,
            ]}
        />,
    );
    expect(screen.getByText("2+ places")).toBeTruthy();
    expect(screen.getByText(/more than the 2 places listed/)).toBeTruthy();
    const fixFirst = screen.getByRole("region", { name: "Fix first" });
    expect(fixFirst.textContent).toContain(
        "Credential written in the repository",
    );
    expect(fixFirst.textContent).not.toContain("test or example file");
});
