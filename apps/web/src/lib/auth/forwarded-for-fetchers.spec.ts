import { typedFetch } from "@services/fetch";
import { axiosApi } from "src/core/utils/axios";

import { loginEmailPassword, refreshAccessToken } from "./fetchers";

/**
 * The X-Forwarded-For NextAuth passes on reaches the API as a header, and
 * nothing is sent when there is none.
 */
jest.mock("src/core/utils/server-side", () => ({ isServerSide: true }));
jest.mock("src/core/utils/helpers", () => ({
    pathToApiUrl: (route: string) => `http://UPSTREAM_HOST${route}`,
}));
jest.mock("src/core/utils/axios", () => ({
    axiosApi: { post: jest.fn().mockResolvedValue({ data: {} }) },
    axiosAuthorized: {},
}));
jest.mock("@services/fetch", () => ({
    typedFetch: jest.fn().mockResolvedValue({ data: {} }),
}));
jest.mock("src/core/config/constants", () => ({
    API_ROUTES: { login: "/auth/login", refreshToken: "/auth/refresh" },
}));

const FORWARDED = "198.51.100.1, 203.0.113.9";

describe("auth fetchers forward the browser's X-Forwarded-For", () => {
    beforeEach(() => jest.clearAllMocks());

    it("login", async () => {
        await loginEmailPassword({ email: "x@y.z", password: "p" }, FORWARDED);
        expect(axiosApi.post).toHaveBeenCalledWith(
            "http://UPSTREAM_HOST/auth/login",
            { email: "x@y.z", password: "p" },
            { headers: { "X-Forwarded-For": FORWARDED } },
        );
    });

    it("refresh", async () => {
        await refreshAccessToken({ refreshToken: "r" }, FORWARDED);
        expect((typedFetch as jest.Mock).mock.calls[0][1].headers).toEqual({
            "X-Forwarded-For": FORWARDED,
        });
    });

    it("none when there is none", async () => {
        await loginEmailPassword({ email: "x@y.z", password: "p" });
        await refreshAccessToken({ refreshToken: "r" }, null);
        expect((axiosApi.post as jest.Mock).mock.calls[0][2].headers).toBe(
            undefined,
        );
        expect((typedFetch as jest.Mock).mock.calls[0][1].headers).toBe(
            undefined,
        );
    });
});
