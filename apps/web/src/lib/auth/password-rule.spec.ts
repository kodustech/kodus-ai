import { PASSWORD_PATTERN, PASSWORD_SYMBOL } from "./password-rule";

// The API applies the same rule (libs/identity/dtos/account-password.ts),
// so a password the form takes is one the API takes.
const fitsRule = (password: string) =>
    password.length >= 8 && PASSWORD_PATTERN.test(password);

describe("account password rule", () => {
    it.each([
        "Ação2026",
        "Senhaé12",
        "Ação2026!",
        "ABCDEF1!",
        "Str0ngP@ssw0rd!",
    ])("takes %s", (password) => {
        expect(fitsRule(password)).toBe(true);
        expect(PASSWORD_SYMBOL.test(password)).toBe(true);
    });

    it.each(["Senha123", "Senha12 x", "senha12!", "Senhaaa!", "Sen1!"])(
        "refuses %s",
        (password) => {
            expect(fitsRule(password)).toBe(false);
        },
    );

    it("does not count a space as the symbol", () => {
        expect(PASSWORD_SYMBOL.test("Senha12 x")).toBe(false);
    });
});
