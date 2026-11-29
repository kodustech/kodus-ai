/** @jest-environment jsdom */
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";
import { AxiosError } from "axios";
import { AuthMode } from "src/core/types";

import { BitbucketModal } from "./bitbucket";

// The Data Center switch measures its size in the browser.
globalThis.ResizeObserver ??= class {
    observe = jest.fn();
    unobserve = jest.fn();
    disconnect = jest.fn();
};

jest.mock("@components/ui/magic-modal", () => ({
    magicModal: { lock: jest.fn(), unlock: jest.fn(), hide: jest.fn() },
    useMagicModalState: () => ({ closeable: true }),
}));
jest.mock("@components/system/git-token-docs", () => ({
    GitTokenDocs: () => null,
}));

// The bodies the API answers a refused Data Center setup with
// (bitbucket-data-center.service.ts, integration-link-error.ts), as the
// exception filter shapes them. The modal must not echo them.
const refusal = (status: number | undefined, message: string) => {
    const error = new AxiosError(message);
    if (status !== undefined) {
        Object.assign(error, {
            status,
            response: {
                status,
                data: {
                    statusCode: status,
                    error: status === 400 ? "Bad Request" : "Error",
                    message,
                },
            },
        });
    }
    return error;
};

const CHECK_URL =
    "Could not connect to Bitbucket Data Center. Check the server URL and credentials, then try again.";
const TRY_AGAIN =
    "Could not confirm the Bitbucket Data Center connection. Please try again.";

it.each([
    {
        failure: "an unreachable host (400)",
        error: refusal(
            400,
            "Kodus could not reach the Bitbucket Data Center host (ENOTFOUND). Check the URL and that the host is reachable from Kodus.",
        ),
        expected: CHECK_URL,
    },
    {
        failure: "a host without a scheme (400)",
        error: refusal(
            400,
            "Include https:// in the Bitbucket Data Center URL, for example https://bitbucket.example.com.",
        ),
        expected: CHECK_URL,
    },
    {
        failure: "a refused token (400)",
        error: refusal(
            400,
            "Bitbucket Data Center did not accept the credentials (401). Check the token and try again.",
        ),
        expected: CHECK_URL,
    },
    {
        failure: "a host that timed out (503)",
        error: refusal(
            503,
            "Kodus could not reach the Bitbucket Data Center host (ETIMEDOUT). Try again in a few minutes, and check that the host accepts connections from Kodus.",
        ),
        expected: TRY_AGAIN,
    },
    {
        failure: "a network error",
        error: refusal(undefined, "Network Error"),
        expected: TRY_AGAIN,
    },
])(
    "shows a visible Data Center error for $failure and lets the user resubmit",
    async ({ error, expected }) => {
        const onSaveAction = jest
            .fn()
            .mockRejectedValueOnce(error)
            .mockResolvedValueOnce(undefined);
        render(<BitbucketModal onSaveAction={onSaveAction} />);

        fireEvent.click(
            screen.getByRole("button", { name: /Bitbucket Data Center/ }),
        );
        for (const [placeholder, value] of [
            ["Enter your Data Center username", "reviewer"],
            ["https://bitbucket.your-company.com", "https://git.example.test"],
            ["Enter your Data Center password", "password"],
        ]) {
            fireEvent.change(screen.getByPlaceholderText(placeholder), {
                target: { value },
            });
        }

        const save = screen.getByRole<HTMLButtonElement>("button", {
            name: "Validate and save",
        });
        expect(save.disabled).toBe(false);
        fireEvent.click(save);

        expect((await screen.findByRole("alert")).textContent).toBe(expected);
        expect(screen.queryByText(error.message)).toBeNull();
        await waitFor(() => expect(save.disabled).toBe(false));

        // Resubmitting the same fields needs no edit first.
        fireEvent.click(save);
        await waitFor(() => expect(onSaveAction).toHaveBeenCalledTimes(2));
        const submission = [
            "password",
            "reviewer",
            "",
            "https://git.example.test",
            AuthMode.BASIC,
        ];
        expect(onSaveAction.mock.calls).toStrictEqual([submission, submission]);
    },
);

it("clears the Data Center error once a field is edited", async () => {
    const onSaveAction = jest
        .fn()
        .mockRejectedValueOnce(refusal(400, "Error authenticating."));
    render(<BitbucketModal onSaveAction={onSaveAction} />);

    fireEvent.click(
        screen.getByRole("button", { name: /Bitbucket Data Center/ }),
    );
    for (const [placeholder, value] of [
        ["Enter your Data Center username", "reviewer"],
        ["https://bitbucket.your-company.com", "https://git.example.test"],
        ["Enter your Data Center password", "password"],
    ]) {
        fireEvent.change(screen.getByPlaceholderText(placeholder), {
            target: { value },
        });
    }
    fireEvent.click(screen.getByRole("button", { name: "Validate and save" }));
    await screen.findByRole("alert");

    fireEvent.change(
        screen.getByPlaceholderText("https://bitbucket.your-company.com"),
        { target: { value: "https://git2.example.test" } },
    );
    expect(screen.queryByRole("alert")).toBeNull();
});

it.each([
    {
        change: "a field is edited",
        interrupt: () =>
            fireEvent.change(
                screen.getByPlaceholderText(
                    "https://bitbucket.your-company.com",
                ),
                { target: { value: "https://git2.example.test" } },
            ),
    },
    {
        change: "the mode is switched and back",
        interrupt: () => {
            const dataCenter = screen.getByRole("button", {
                name: /Bitbucket Data Center/,
            });
            fireEvent.click(dataCenter);
            fireEvent.click(dataCenter);
        },
    },
])(
    "drops a refusal that arrives after $change while it was pending",
    async ({ interrupt }) => {
        let rejectSave: (error: unknown) => void = () => {};
        const onSaveAction = jest.fn(
            () =>
                new Promise<void>((_resolve, reject) => {
                    rejectSave = reject;
                }),
        );
        render(<BitbucketModal onSaveAction={onSaveAction} />);

        fireEvent.click(
            screen.getByRole("button", { name: /Bitbucket Data Center/ }),
        );
        for (const [placeholder, value] of [
            ["Enter your Data Center username", "reviewer"],
            ["https://bitbucket.your-company.com", "https://git.example.test"],
            ["Enter your Data Center password", "password"],
        ]) {
            fireEvent.change(screen.getByPlaceholderText(placeholder), {
                target: { value },
            });
        }
        fireEvent.click(
            screen.getByRole("button", { name: "Validate and save" }),
        );
        await waitFor(() => expect(onSaveAction).toHaveBeenCalledTimes(1));

        interrupt();
        // Settle the rejection and its state updates before asserting.
        await act(async () => {
            rejectSave(refusal(400, "Error authenticating."));
        });

        const save = screen.getByRole<HTMLButtonElement>("button", {
            name: "Validate and save",
        });
        await waitFor(() => expect(save.disabled).toBe(false));
        expect(screen.queryByRole("alert")).toBeNull();
    },
);
