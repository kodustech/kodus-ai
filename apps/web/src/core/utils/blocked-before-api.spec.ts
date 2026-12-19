import {
    BLOCKED_BEFORE_API_MESSAGE,
    blockedRouteTemplate,
    isBlockedBeforeApi,
    reportBlockedBeforeApi,
} from "./blocked-before-api";

const captureBlockedBeforeApi = jest.fn();

jest.mock("./blocked-before-api-telemetry", () => ({
    captureBlockedBeforeApi: (...args: unknown[]) =>
        captureBlockedBeforeApi(...args),
}));

// The WAF's answer: an HTML page, no API error body.
const WAF_PAGE = "<html><head><title>403 Forbidden</title></head></html>";
const API_FORBIDDEN = { statusCode: 403, message: "Forbidden resource" };

const axiosError = (status: number, data: unknown) =>
    Object.assign(new Error("Request failed"), { response: { status, data } });

const typedFetchError = (statusCode: number, body: unknown) =>
    Object.assign(new Error("Forbidden"), { statusCode, body });

describe("isBlockedBeforeApi", () => {
    it("reads a 403 without the API's body as refused before the API", () => {
        expect(isBlockedBeforeApi(axiosError(403, WAF_PAGE))).toBe(true);
        expect(isBlockedBeforeApi(axiosError(403, undefined))).toBe(true);
        expect(isBlockedBeforeApi(typedFetchError(403, undefined))).toBe(true);
    });

    it("leaves a 403 the API answered to the screen's own message", () => {
        expect(isBlockedBeforeApi(axiosError(403, API_FORBIDDEN))).toBe(false);
        expect(isBlockedBeforeApi(typedFetchError(403, API_FORBIDDEN))).toBe(
            false,
        );
    });

    it("ignores any other status", () => {
        expect(isBlockedBeforeApi(axiosError(401, WAF_PAGE))).toBe(false);
        expect(isBlockedBeforeApi(axiosError(500, undefined))).toBe(false);
        expect(isBlockedBeforeApi(typedFetchError(404, undefined))).toBe(false);
    });

    it("does not take the API's error body itself for a refusal", () => {
        // A plain object with statusCode 403 is the body, not a thrown error.
        expect(isBlockedBeforeApi({ statusCode: 403 })).toBe(false);
        expect(isBlockedBeforeApi(undefined)).toBe(false);
        expect(isBlockedBeforeApi(null)).toBe(false);
        expect(isBlockedBeforeApi("403")).toBe(false);
    });
});

describe("blockedRouteTemplate", () => {
    it("drops the proxy mount, the host and the query string", () => {
        expect(
            blockedRouteTemplate(
                "/api/proxy/api/parameters/create-or-update-code-review?teamId=team-1",
            ),
        ).toBe("/parameters/create-or-update-code-review");
        expect(
            blockedRouteTemplate(
                "https://api.kodus.io/code-review/custom-agents/try?x=1",
            ),
        ).toBe("/code-review/custom-agents/try");
    });

    it("replaces every segment that is not a plain word", () => {
        expect(
            blockedRouteTemplate(
                "/api/proxy/api/runtime/environments/0f3c2a9e-7b1d-4c1e-9a55-2f6b8d0e1a42/configuration/variables/42/rotate",
            ),
        ).toBe(
            "/runtime/environments/:param/configuration/variables/:param/rotate",
        );
        expect(
            blockedRouteTemplate("/cli/kody-rules/someone@example.test"),
        ).toBe("/cli/kody-rules/:param");
    });

    it("never keeps a secret from the path or the query", () => {
        const route = blockedRouteTemplate(
            "/api/proxy/api/runtime/secrets/sk_live_CANARY123?token=CANARY456#CANARY789",
        );
        expect(route).toBe("/runtime/secrets/:param");
        expect(route).not.toMatch(/CANARY/);
    });

    it("is bounded and returns nothing without a URL", () => {
        expect(blockedRouteTemplate(`/${"a".repeat(500)}`)).toHaveLength(200);
        expect(blockedRouteTemplate(undefined)).toBeUndefined();
        expect(blockedRouteTemplate("")).toBeUndefined();
    });
});

describe("reportBlockedBeforeApi", () => {
    beforeEach(() => captureBlockedBeforeApi.mockReset());

    it("records only the route template and the method", async () => {
        const warn = jest
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);

        reportBlockedBeforeApi(
            "/api/proxy/api/runtime/secrets/sk_live_CANARY123?token=CANARY456",
            "post",
        );
        await new Promise((resolve) => setTimeout(resolve, 0));

        const expected = { route: "/runtime/secrets/:param", method: "POST" };
        expect(warn).toHaveBeenCalledWith(expect.any(String), expected);
        expect(captureBlockedBeforeApi).toHaveBeenCalledWith(expected);
        expect(
            JSON.stringify([
                warn.mock.calls,
                captureBlockedBeforeApi.mock.calls,
            ]),
        ).not.toMatch(/CANARY/);
        warn.mockRestore();
    });

    it("records nothing without a URL", async () => {
        const warn = jest
            .spyOn(console, "warn")
            .mockImplementation(() => undefined);

        reportBlockedBeforeApi(undefined, "POST");
        await new Promise((resolve) => setTimeout(resolve, 0));

        expect(warn).not.toHaveBeenCalled();
        expect(captureBlockedBeforeApi).not.toHaveBeenCalled();
        warn.mockRestore();
    });
});

describe("BLOCKED_BEFORE_API_MESSAGE", () => {
    // The deployment mode is read once, when the module loads.
    const load = async (nodeEnv: string) => {
        const previous = process.env.WEB_NODE_ENV;
        process.env.WEB_NODE_ENV = nodeEnv;
        let message = "";
        try {
            await jest.isolateModulesAsync(async () => {
                ({ BLOCKED_BEFORE_API_MESSAGE: message } =
                    await import("./blocked-before-api"));
            });
        } finally {
            if (previous === undefined) delete process.env.WEB_NODE_ENV;
            else process.env.WEB_NODE_ENV = previous;
        }
        return message;
    };

    it("sends cloud users to support", async () => {
        expect(await load("production")).toMatch(/contact support/);
        expect(BLOCKED_BEFORE_API_MESSAGE).toMatch(/contact support/);
    });

    it("sends self-hosted users to whoever runs their server", async () => {
        const message = await load("self-hosted");
        expect(message).toMatch(/whoever runs your Kodus server/);
        expect(message).not.toMatch(/contact support/);
    });
});
