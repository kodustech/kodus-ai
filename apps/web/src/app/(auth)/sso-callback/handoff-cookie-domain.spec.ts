import { handoffCookieDomain } from "./handoff-cookie-domain";

/**
 * The cookie is removed with the Domain the API gave it
 * (apps/api/src/utils/derive-sso-cookie-domain.ts): the same pairs give the
 * same answer here.
 */
describe("handoffCookieDomain", () => {
    it.each([
        ["app.kodus.io", "https://api.kodus.io", ".kodus.io"],
        ["kodus.acme.co", "https://kodus-api.acme.co", ".acme.co"],
        [
            "1-2-3-4.sslip.io",
            "https://kodus-api.1-2-3-4.sslip.io",
            ".1-2-3-4.sslip.io",
        ],
        ["Web.Acme.CO:8443", "https://api.acme.co:3001", ".acme.co"],
        ["a.acme.co, proxy.internal", "https://b.acme.co", ".acme.co"],
    ])("%s with %s gives %s", (appHost, apiUrl, expected) => {
        expect(handoffCookieDomain({ appHost, apiUrl })).toBe(expected);
    });

    it.each([
        [
            "hosts with only the top-level domain in common",
            "kodus.acme.co",
            "https://api.other.co",
        ],
        ["an address", "10.0.0.5", "https://10.0.0.6"],
        ["an IPv6 address", "[::1]", "https://[::1]:3001"],
        ["a bare service name", "web", "http://kodus-api:3001"],
        ["no API address", "app.kodus.io", ""],
        ["no app host", null, "https://api.kodus.io"],
    ])("gives no Domain for %s", (_label, appHost, apiUrl) => {
        expect(handoffCookieDomain({ appHost, apiUrl })).toBeUndefined();
    });

    it("gives no Domain in development", () => {
        expect(
            handoffCookieDomain({
                appHost: "app.kodus.io",
                apiUrl: "https://api.kodus.io",
                nodeEnv: "development",
            }),
        ).toBeUndefined();
    });
});
