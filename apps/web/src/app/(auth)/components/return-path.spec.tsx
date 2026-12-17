/** @jest-environment jsdom */
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";

import { AcceptInviteForm } from "./invite-form";
import { OAuthButtons } from "./oauth";
import { UserAuthForm } from "./user-auth-form";

const mockSignIn = jest.fn();
jest.mock("next-auth/react", () => ({
    signIn: (...args: unknown[]) => mockSignIn(...args),
}));
jest.mock("src/lib/auth/fetchers", () => ({
    ssoCheck: async () => ({ active: false }),
    ssoLogin: jest.fn(),
    completeUserInvitation: async () => ({ data: { statusCode: 201 } }),
}));
let mockParams = new URLSearchParams();
const mockRouter = { push: jest.fn() };
jest.mock("next/navigation", () => ({
    useSearchParams: () => mockParams,
    useRouter: () => mockRouter,
}));

const setCallbackUrl = (value: string | null) => {
    mockParams = new URLSearchParams(
        value === null ? {} : { callbackUrl: value },
    );
};

const typeInto = (placeholder: string, value: string) =>
    fireEvent.change(screen.getByPlaceholderText(placeholder), {
        target: { value },
    });

const returnPath = () => mockSignIn.mock.calls[0][1].redirectTo;

const CASES: [string | null, string][] = [
    [null, "/"],
    ["/pull-requests?page=2#top", "/pull-requests?page=2#top"],
    [`${window.location.origin}/cockpit?a=1`, "/cockpit?a=1"],
    ["https://other.example/x", "/"],
    ["//other.example/x", "/"],
    ["javascript:void(0)", "/"],
    ["https://[", "/"],
];

beforeEach(() => jest.clearAllMocks());

describe("return path after signing in", () => {
    it.each(CASES)("password, callbackUrl %p goes to %p", async (url, path) => {
        setCallbackUrl(url);
        render(<UserAuthForm />);

        typeInto("Your corporate email address", "jane@acme.test");
        fireEvent.click(screen.getByRole("button", { name: /continue/i }));
        await screen.findByPlaceholderText("Type your password");
        typeInto("Type your password", "Str0ng!pass");
        fireEvent.click(screen.getByRole("button", { name: /^sign in$/i }));

        await waitFor(() => expect(mockSignIn).toHaveBeenCalled());
        expect(returnPath()).toBe(path);
    });

    it.each(CASES)("provider, callbackUrl %p goes to %p", async (url, path) => {
        setCallbackUrl(url);
        render(<OAuthButtons />);

        for (const name of [/github/i, /gitlab/i]) {
            mockSignIn.mockClear();
            await act(async () => {
                fireEvent.click(screen.getByRole("button", { name }));
            });
            expect(returnPath()).toBe(path);
        }
    });

    it("provider sign-up always goes to the setup", async () => {
        setCallbackUrl("/cockpit");
        render(<OAuthButtons isSignUp />);
        await act(async () => {
            fireEvent.click(screen.getByRole("button", { name: /github/i }));
        });
        expect(returnPath()).toBe("/setup");
    });

    it.each(CASES)("invite, callbackUrl %p goes to %p", async (url, path) => {
        setCallbackUrl(url);
        render(
            <AcceptInviteForm
                email="jane@acme.test"
                organizationName="Acme"
                inviteToken="token"
            />,
        );

        typeInto("Enter your name", "Jane Doe");
        typeInto("Create your password", "Str0ng!pass");
        typeInto("Re-enter your password", "Str0ng!pass");
        const submit = screen
            .getAllByRole("button")
            .find((b) => b.getAttribute("type") === "submit")!;
        await waitFor(() => expect(submit).toHaveProperty("disabled", false));
        fireEvent.click(submit);

        await waitFor(() => expect(mockSignIn).toHaveBeenCalled());
        expect(returnPath()).toBe(path);
    });
});

describe("sign-in opened by a GitHub App installation", () => {
    it.each(["", window.location.origin])(
        "goes to the integration page (origin %p)",
        (origin) => {
            setCallbackUrl(
                `${origin}/setup/github?setup_action=install&installation_id=42`,
            );
            render(<UserAuthForm />);
            expect(mockRouter.push).toHaveBeenCalledWith(
                "/github-integration?installation_id=42",
            );
        },
    );

    it("stays on the form for an address outside the app", () => {
        setCallbackUrl(
            "https://other.example/?setup_action=install&installation_id=42",
        );
        render(<UserAuthForm />);
        expect(mockRouter.push).not.toHaveBeenCalled();
    });
});
