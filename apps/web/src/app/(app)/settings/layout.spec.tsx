/** @jest-environment jsdom */
import "@testing-library/jest-dom";

import { render, screen } from "@testing-library/react";

import Layout from "./layout";

jest.mock("./_components/settings-shell-skeleton", () => ({
    SettingsShellSkeleton: () => <div>Loading settings</div>,
}));

// Repository management must work even if the review configuration can't load.
jest.mock("./_components/_layout", () => ({
    SettingsLayout: () => {
        throw new Error("Review config unavailable");
    },
}));

it("renders settings siblings without mounting Code Review", () => {
    render(
        <Layout>
            <h1>Repositories</h1>
        </Layout>,
    );
    expect(
        screen.getByRole("heading", { name: "Repositories" }),
    ).toBeInTheDocument();
});
