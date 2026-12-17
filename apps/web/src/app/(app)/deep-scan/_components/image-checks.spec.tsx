/** @jest-environment jsdom */
import { fireEvent, render, screen } from "@testing-library/react";

import { ImageChecks } from "./image-checks";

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
