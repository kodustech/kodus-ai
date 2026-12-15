/** @jest-environment jsdom */
import {
    act,
    fireEvent,
    render,
    screen,
    waitFor,
} from "@testing-library/react";

import { RegisterPageContent } from "./register-page-content";

const mockRegisterUser = jest.fn();
jest.mock("src/lib/auth/fetchers", () => ({
    checkForEmailExistence: async () => undefined,
    registerUser: (...args: unknown[]) => mockRegisterUser(...args),
}));
jest.mock("src/lib/attribution/first-touch", () => ({
    readFirstTouchFromDocument: () => undefined,
}));
jest.mock("next-auth/react", () => ({ signIn: jest.fn() }));
let mockSearch = "";
jest.mock("next/navigation", () => ({
    useSearchParams: () => new URLSearchParams(mockSearch),
}));
jest.mock("./oauth", () => ({ OAuthButtons: () => null }));

const DISPOSABLE =
    "Disposable email addresses cannot be used to sign up. Use your work email.";

const apiError = (status: number, data: unknown) =>
    Object.assign(new Error("Request failed"), {
        isAxiosError: true,
        response: { status, data },
    });

const typeInto = (placeholder: string, value: string) =>
    fireEvent.change(screen.getByPlaceholderText(placeholder), {
        target: { value },
    });

// Fills step 1, continues, fills step 2 and submits.
const signUpWith = async (email: string) => {
    typeInto("Enter a corporate email address", email);
    const continueButton = screen.getByRole("button", { name: /continue/i });
    await waitFor(() =>
        expect(continueButton).toHaveProperty("disabled", false),
    );
    fireEvent.click(continueButton);

    await screen.findByText("Sign up with e-mail");
    typeInto("Enter your name", "Jane Doe");
    const [password, confirm] = screen.getAllByPlaceholderText(/password/i);
    fireEvent.change(password, { target: { value: "Str0ng!pass" } });
    fireEvent.change(confirm, { target: { value: "Str0ng!pass" } });

    const submit = screen.getByRole("button", { name: /^sign up$/i });
    await waitFor(() => expect(submit).toHaveProperty("disabled", false));
    await act(async () => {
        fireEvent.click(submit);
    });
};

/**
 * The sign-up form sends the request from its second step, but the email
 * field lives on the first. A refusal tied to the email must take the user
 * back to the field it is about.
 */
describe("sign-up form: refused email", () => {
    beforeEach(() => {
        jest.clearAllMocks();
        mockSearch = "";
    });

    it("goes back to the email step and shows why a disposable email was refused", async () => {
        mockRegisterUser.mockRejectedValue(
            apiError(400, { error_key: "DISPOSABLE_EMAIL" }),
        );
        render(<RegisterPageContent />);

        await signUpWith("someone@mailinator.com");

        expect(await screen.findByText(DISPOSABLE)).toBeTruthy();
        expect(screen.getByText("Get Started Now")).toBeTruthy();
        expect(screen.queryByText("Sign up with e-mail")).toBeNull();
    });

    it("goes back to the email step when the email is already registered", async () => {
        mockRegisterUser.mockRejectedValue(
            apiError(409, { error_key: "DUPLICATE_USER_EMAIL" }),
        );
        render(<RegisterPageContent />);

        await signUpWith("someone@acme.test");

        expect(
            await screen.findByText(
                "An account using this email address is already registered.",
            ),
        ).toBeTruthy();
        expect(screen.getByText("Get Started Now")).toBeTruthy();
    });

    it.each([
        [400, "DISPOSABLE_EMAIL", DISPOSABLE],
        [
            409,
            "DUPLICATE_USER_EMAIL",
            "An account using this email address is already registered.",
        ],
    ])(
        "keeps the form when the user goes back before a %s %s refusal arrives",
        async (status, errorKey, message) => {
            let refuse: (error: unknown) => void = () => undefined;
            mockRegisterUser.mockReturnValue(
                new Promise((_, reject) => {
                    refuse = reject;
                }),
            );
            const { container } = render(<RegisterPageContent />);

            await signUpWith("someone@acme.test");
            fireEvent.click(
                screen.getByRole("button", { name: /back to sign up/i }),
            );
            await act(async () => {
                refuse(apiError(status, { error_key: errorKey }));
            });

            expect(container.innerHTML).not.toBe("");
            expect(screen.getByText("Get Started Now")).toBeTruthy();
            expect(await screen.findByText(message)).toBeTruthy();
        },
    );

    it("says why when an OAuth sign-up comes back refused for a disposable email", () => {
        mockSearch = "reason=disposable-email";
        render(<RegisterPageContent />);

        expect(screen.getByText(DISPOSABLE)).toBeTruthy();
    });

    it("shows no refusal on a plain visit", () => {
        render(<RegisterPageContent />);

        expect(screen.queryByText(DISPOSABLE)).toBeNull();
    });
});
