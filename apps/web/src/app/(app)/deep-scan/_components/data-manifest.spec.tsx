/** @jest-environment jsdom */
import type { DataManifest as Manifest } from "@services/security-scans/types";
import { fireEvent, render, screen } from "@testing-library/react";

import { DataManifest } from "./data-manifest";

const manifest: Manifest = {
    provider: "api.example.test",
    model: "model-x",
    paths: [
        { path: "src/a.ts", bytes: 2048, reads: 3, via: ["tool", "snippet"] },
        { path: "Dockerfile", bytes: 0, reads: 1, via: ["derived"] },
        {
            path: "api.yaml",
            repo: "acme/worker",
            bytes: 100,
            reads: 1,
            via: ["derived"],
        },
    ],
    refused: [{ path: ".npmrc", count: 2 }],
    totals: {
        pathsSent: 3,
        bytesSent: 2148,
        refusedCount: 1,
        unattributedBytes: 4096,
        promptInputTokens: 12000,
    },
};

describe("DataManifest", () => {
    const none = {
        ...manifest,
        model: "openai_compatible:team/model-x",
        paths: [],
        refused: [],
        totals: {
            pathsSent: 0,
            bytesSent: 0,
            refusedCount: 0,
            unattributedBytes: 0,
            promptInputTokens: 900,
        },
    };

    it("says in one line that no file was sent, and what the summary was written from", () => {
        const { container, rerender } = render(
            <DataManifest scanId="s1" manifest={none} summarized />,
        );
        expect(container.textContent).toBe(
            "No repository file was sent to the model. The summary was written from issue titles, resource names and counts, sent to api.example.test (team/model-x).",
        );
        rerender(<DataManifest scanId="s1" manifest={none} />);
        expect(container.textContent).toBe(
            "No repository file was sent to the model.",
        );
    });

    it("never says no file was sent of output it could not tie to a file", () => {
        const { container } = render(
            <DataManifest
                scanId="s1"
                manifest={{
                    ...none,
                    totals: { ...none.totals, unattributedBytes: 10 },
                }}
            />,
        );
        expect(container.textContent).not.toContain("No repository file");
    });

    it("shows the summary line collapsed, and the table once opened", () => {
        render(<DataManifest scanId="s1" manifest={manifest} />);
        expect(screen.getByText("What was sent to the model")).toBeTruthy();
        expect(
            screen.getByText(
                "Sent to api.example.test (model-x): 3 files, 2.1 KB. Not sent: 1 credential file.",
            ),
        ).toBeTruthy();
        // Collapsed: the table is not rendered.
        expect(screen.queryByText("src/a.ts")).toBeNull();
        expect(screen.queryByText("Download manifest (JSON)")).toBeNull();

        fireEvent.click(screen.getByRole("button", { name: /What was sent/ }));
        expect(screen.getByText("src/a.ts")).toBeTruthy();
        expect(screen.getByText("acme/worker: api.yaml")).toBeTruthy();
        expect(screen.getByText("Not sent to the model")).toBeTruthy();
        expect(
            screen.getByText(
                ".npmrc is a credential file. Deep Scan does not read it.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByText(
                "Credential files are never sent to the model. Deep Scan refuses to read them.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByText(
                "Plus 4.0 KB of command output that could not be tied to a file.",
            ),
        ).toBeTruthy();
    });

    it("says when the list was cut", () => {
        render(
            <DataManifest
                scanId="s1"
                manifest={{ ...manifest, truncated: 5 }}
            />,
        );
        fireEvent.click(screen.getByRole("button", { name: /What was sent/ }));
        expect(
            screen.getByText(
                "The list shows the first 2,000 paths by size. Totals include every path.",
            ),
        ).toBeTruthy();
    });

    it("says so for a scan that ran before the record existed", () => {
        render(<DataManifest scanId="s1" />);
        expect(
            screen.getByText("This scan ran before the data record existed."),
        ).toBeTruthy();
        expect(screen.queryByText("Download manifest (JSON)")).toBeNull();
    });

    it("downloads the manifest as JSON without file contents", async () => {
        const blobs: Blob[] = [];
        URL.createObjectURL = jest.fn((b: Blob) => {
            blobs.push(b);
            return "blob:x";
        });
        URL.revokeObjectURL = jest.fn();
        const click = jest
            .spyOn(HTMLAnchorElement.prototype, "click")
            .mockImplementation(() => undefined);
        render(<DataManifest scanId="s1" manifest={manifest} />);
        fireEvent.click(screen.getByRole("button", { name: /What was sent/ }));
        fireEvent.click(screen.getByText("Download manifest (JSON)"));
        expect(click).toHaveBeenCalled();
        const text = await new Promise<string>((resolve) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.readAsText(blobs[0]);
        });
        expect(JSON.parse(text)).toEqual(manifest);
        click.mockRestore();
    });
});

describe("DataManifest bytes, tokens and what was left out", () => {
    const open = (m: Manifest) => {
        render(<DataManifest scanId="s1" manifest={m} />);
        fireEvent.click(screen.getByRole("button", { name: /What was sent/ }));
    };

    it("says bytes are not comparable with tokens, and shows the metered tokens apart", () => {
        open(manifest);
        expect(
            screen.getByText(
                "Bytes are the text of files that entered the model's context (search output and reads), counted once per line returned. They are not comparable with tokens: tokens also count the instructions and the conversation re-sent at each step.",
            ),
        ).toBeTruthy();
        expect(
            screen.getByText("The provider metered 12,000 input tokens."),
        ).toBeTruthy();
    });

    it("shows what was left out only when the manifest says so", () => {
        open({
            ...manifest,
            leftOut: { lines: 137, paths: 37, bytes: 19_938_024 },
        });
        expect(
            screen.getByText(
                "Left out: 19.0 MB from 37 data files (large data, lockfiles, minified bundles).",
            ),
        ).toBeTruthy();
    });

    it("renders an older manifest as before, with no left-out line", () => {
        open(manifest);
        expect(screen.queryByText(/Left out:/)).toBeNull();
    });
});
