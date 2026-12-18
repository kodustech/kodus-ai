import { GET, POST } from "../../app/api/auth/[...nextauth]/route";

/**
 * What the browser gets back from the auth route after a failed sign-in. The
 * fake handlers answer like Auth.js does: an absolute address on the origin
 * the server sees, with no return path.
 */
const INTERNAL = "http://localhost:3000";
const ERROR_URL = `${INTERNAL}/sign-in?error=CredentialsSignin&code=credentials`;

jest.mock("src/core/config/auth", () => ({
    handlers: { GET: jest.fn(), POST: jest.fn() },
}));
const mockHandlers: Record<"GET" | "POST", jest.Mock> = jest.requireMock(
    "src/core/config/auth",
).handlers;

const RETURN_PATH = "/github-integration?installation_id=42";

const signInRequest = (callbackUrl: string, fetchFlow = true) =>
    new Request(`${INTERNAL}/api/auth/callback/credentials`, {
        method: "POST",
        headers: {
            "Content-Type": "application/x-www-form-urlencoded",
            ...(fetchFlow ? { "X-Auth-Return-Redirect": "1" } : {}),
        },
        body: new URLSearchParams({
            email: "jane@acme.test",
            password: "wrong",
            csrfToken: "t",
            callbackUrl,
        }),
    });

const sentTo = async (response: Response) =>
    response.headers.get("Location") ?? (await response.json()).url;

beforeEach(() => jest.resetAllMocks());

describe("failed sign-in keeps the return path", () => {
    it("password form: back on the sign-in page with the same return path", async () => {
        mockHandlers.POST.mockResolvedValue(Response.json({ url: ERROR_URL }));

        const url = await sentTo(await POST(signInRequest(RETURN_PATH) as any));

        expect(url.startsWith("/sign-in?")).toBe(true);
        const params = new URL(url, "https://app.example.test").searchParams;
        expect(params.get("error")).toBe("CredentialsSignin");
        expect(params.get("code")).toBe("credentials");
        expect(params.get("callbackUrl")).toBe(RETURN_PATH);
    });

    it("plain form post: the redirect is a path with the return path", async () => {
        mockHandlers.POST.mockResolvedValue(Response.redirect(ERROR_URL, 302));

        const response = await POST(signInRequest(RETURN_PATH, false) as any);

        expect(response.status).toBe(302);
        expect(await sentTo(response)).toBe(
            `/sign-in?error=CredentialsSignin&code=credentials&callbackUrl=${encodeURIComponent(RETURN_PATH)}`,
        );
    });

    it("keeps the session cookies of the original answer", async () => {
        mockHandlers.POST.mockResolvedValue(
            Response.json(
                { url: ERROR_URL },
                { headers: { "Set-Cookie": "authjs.csrf-token=x; Path=/" } },
            ),
        );

        const response = await POST(signInRequest(RETURN_PATH) as any);

        expect(response.headers.get("Set-Cookie")).toBe(
            "authjs.csrf-token=x; Path=/",
        );
    });

    it.each([
        "https://other.example/x",
        "//other.example/x",
        "javascript:void(0)",
        "/",
        "",
    ])("return path %p is not carried over", async (callbackUrl) => {
        mockHandlers.POST.mockResolvedValue(Response.json({ url: ERROR_URL }));

        const url = await sentTo(await POST(signInRequest(callbackUrl) as any));

        expect(url).toBe("/sign-in?error=CredentialsSignin&code=credentials");
    });

    it("provider error: path only, return path taken from the Auth.js cookie", async () => {
        mockHandlers.GET.mockResolvedValue(
            Response.redirect(`${INTERNAL}/error?error=AccessDenied`, 302),
        );
        const request = new Request(`${INTERNAL}/api/auth/callback/github`, {
            headers: {
                Cookie: `authjs.callback-url=${encodeURIComponent(RETURN_PATH)}`,
            },
        });

        expect(await sentTo(await GET(request as any))).toBe(
            "/error?error=AccessDenied",
        );
    });

    it("provider error on the sign-in page keeps the return path", async () => {
        mockHandlers.GET.mockResolvedValue(
            Response.redirect(
                `${INTERNAL}/sign-in?error=OAuthAccountNotLinked`,
                302,
            ),
        );
        const request = new Request(`${INTERNAL}/api/auth/callback/github`, {
            headers: {
                Cookie: `__Secure-authjs.callback-url=${encodeURIComponent(RETURN_PATH)}`,
            },
        });

        const url = await sentTo(await GET(request as any));

        expect(url).toBe(
            `/sign-in?error=OAuthAccountNotLinked&callbackUrl=${encodeURIComponent(RETURN_PATH)}`,
        );
    });

    it("successful sign-in answers are left as they are", async () => {
        mockHandlers.POST.mockResolvedValue(
            Response.json({ url: RETURN_PATH }),
        );

        const response = await POST(signInRequest(RETURN_PATH) as any);

        expect(await sentTo(response)).toBe(RETURN_PATH);
    });

    it.each([
        ["a successful sign-in", Response.json({ url: RETURN_PATH })],
        [
            "an error page other than sign-in",
            Response.json({ url: `${INTERNAL}/error?error=Configuration` }),
        ],
    ])("the form body is not read for %s", async (_, answer) => {
        mockHandlers.POST.mockResolvedValue(answer);
        const formData = jest.spyOn(Request.prototype, "formData");

        await POST(signInRequest(RETURN_PATH) as any);

        expect(formData).not.toHaveBeenCalled();
        formData.mockRestore();
    });
});
