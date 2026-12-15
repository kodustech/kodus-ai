import { axiosApi, axiosAuthorized } from "src/core/utils/axios";

import { resendConfirmEmail, sendForgotPasswordMail } from "./fetchers";

/**
 * forgot-password and resend-email answer the same for every address. The
 * only thing the screens learn is whether the install can send email at all,
 * so they can say that no email went out.
 */

jest.mock("src/core/utils/server-side", () => ({ isServerSide: false }));

jest.mock("src/core/utils/helpers", () => ({
    pathToApiUrl: (route: string) => `http://UPSTREAM_HOST${route}`,
}));

jest.mock("src/core/utils/axios", () => ({
    axiosApi: { post: jest.fn() },
    axiosAuthorized: { post: jest.fn() },
}));

jest.mock("@services/fetch", () => ({
    typedFetch: jest.fn(),
}));

jest.mock("src/core/config/constants", () => ({
    API_ROUTES: {
        forgotPassword: "/auth/forgot-password",
        resendEmail: "/auth/resend-email",
    },
}));

describe("email delivery on the forgot-password and resend-email answers", () => {
    beforeEach(() => jest.clearAllMocks());

    // axiosApi resolves the whole axios response; the API body is
    // { data: <payload> }.
    it.each([
        [true, true],
        [false, false],
        [undefined, true],
    ])(
        "forgot-password: API says %p, the screen reads %p",
        async (fromApi, expected) => {
            (axiosApi.post as jest.Mock).mockResolvedValue({
                data: { data: { emailDeliveryConfigured: fromApi } },
            });

            await expect(
                sendForgotPasswordMail("member@acme.example"),
            ).resolves.toEqual({ emailDeliveryConfigured: expected });
        },
    );

    // axiosAuthorized resolves the API body itself.
    it.each([
        [true, true],
        [false, false],
        [undefined, true],
    ])(
        "resend-email: API says %p, the screen reads %p",
        async (fromApi, expected) => {
            (axiosAuthorized.post as jest.Mock).mockResolvedValue({
                data: { emailDeliveryConfigured: fromApi },
            });

            await expect(
                resendConfirmEmail("member@acme.example"),
            ).resolves.toEqual({ emailDeliveryConfigured: expected });
        },
    );
});
