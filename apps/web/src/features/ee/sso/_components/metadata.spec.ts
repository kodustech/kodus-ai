import { createServer, get, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { useAgent } from "request-filtering-agent";

import { fetchAndParseMetadata, parseMetadataFromFile } from "./metadata";
import { metadataAddressFilter } from "./metadata-address-filter";

/**
 * The identity provider's metadata is fetched only for a caller who can
 * configure SSO, only from an address the install may reach, and only from
 * the address that was given.
 */

// What the API answers when asked whether the caller can configure SSO.
const canAccessMock = jest.fn();
jest.mock("@services/permissions/fetch", () => ({
    canAccess: (...args: unknown[]) => canAccessMock(...args),
}));

let selfHosted = false;
jest.mock("src/core/utils/self-hosted", () => ({
    get isSelfHosted() {
        return selfHosted;
    },
}));

const METADATA = `<?xml version="1.0"?>
<EntityDescriptor xmlns="urn:oasis:names:tc:SAML:2.0:metadata" entityID="https://idp.example/entity">
  <IDPSSODescriptor protocolSupportEnumeration="urn:oasis:names:tc:SAML:2.0:protocol">
    <KeyDescriptor use="signing">
      <KeyInfo xmlns="http://www.w3.org/2000/09/xmldsig#">
        <X509Data><X509Certificate>TUlJQ2Zha2U=</X509Certificate></X509Data>
      </KeyInfo>
    </KeyDescriptor>
    <NameIDFormat>urn:oasis:names:tc:SAML:1.1:nameid-format:emailAddress</NameIDFormat>
    <SingleSignOnService Binding="urn:oasis:names:tc:SAML:2.0:bindings:HTTP-Redirect" Location="https://idp.example/sso"/>
  </IDPSSODescriptor>
</EntityDescriptor>`;

describe("SSO metadata actions", () => {
    let server: Server;
    let port: number;
    let seen: string[];

    beforeAll(async () => {
        server = createServer((req, res) => {
            seen.push(req.url ?? "");
            const hops: Record<string, string> = {
                "/moved": "/metadata",
                "/r4": "/r3",
                "/r3": "/r2",
                "/r2": "/r1",
                "/r1": "/metadata",
                "/to-link-local": "http://169.254.169.254/latest/meta-data/",
                "/to-file": "file:///etc/hosts",
            };
            const next = hops[req.url ?? ""];
            if (next) {
                res.writeHead(302, { location: next });
                res.end();
                return;
            }
            res.writeHead(200, { "content-type": "application/xml" });
            res.end(METADATA);
        });
        await new Promise<void>((resolve) =>
            server.listen(0, "127.0.0.1", resolve),
        );
        port = (server.address() as AddressInfo).port;
    });

    afterAll(
        () => new Promise<void>((resolve) => server.close(() => resolve())),
    );

    beforeEach(() => {
        seen = [];
        selfHosted = false;
        canAccessMock.mockReset();
        canAccessMock.mockResolvedValue(true);
        jest.spyOn(console, "error").mockImplementation(() => undefined);
    });

    afterEach(() => jest.restoreAllMocks());

    describe("who may call them", () => {
        it.each([
            [
                "cannot configure SSO",
                () => canAccessMock.mockResolvedValue(false),
            ],
            [
                "has a permission that cannot be read",
                () => canAccessMock.mockRejectedValue(new Error("down")),
            ],
        ])("fetches nothing for a caller who %s", async (_label, arrange) => {
            selfHosted = true;
            arrange();

            await expect(
                fetchAndParseMetadata(`http://127.0.0.1:${port}/metadata`),
            ).rejects.toThrow("FORBIDDEN");

            expect(canAccessMock).toHaveBeenCalledWith(
                "organization_settings",
                "create",
            );
            expect(seen).toEqual([]);
        });

        it("parses no file for a caller who cannot configure SSO", async () => {
            canAccessMock.mockResolvedValue(false);

            await expect(parseMetadataFromFile(METADATA)).rejects.toThrow(
                "FORBIDDEN",
            );
        });

        it("parses a file for a caller who can configure SSO", async () => {
            await expect(parseMetadataFromFile(METADATA)).resolves.toEqual(
                expect.objectContaining({
                    success: true,
                    idpIssuer: "https://idp.example/entity",
                    entryPoint: "https://idp.example/sso",
                }),
            );
        });
    });

    describe("on cloud", () => {
        it.each([
            [
                "written as an address",
                () => `http://127.0.0.1:${port}/metadata`,
            ],
            ["behind a name", () => `http://localhost:${port}/metadata`],
        ])(
            "does not connect to an address of its own network %s",
            async (_label, url) => {
                await expect(fetchAndParseMetadata(url())).resolves.toEqual({
                    success: false,
                    error: "Failed to fetch metadata",
                });

                expect(seen).toEqual([]);
            },
        );
    });

    describe("on a self-hosted install", () => {
        beforeEach(() => {
            selfHosted = true;
        });

        it("reads the metadata of an identity provider on the private network", async () => {
            await expect(
                fetchAndParseMetadata(`http://127.0.0.1:${port}/metadata`),
            ).resolves.toEqual(
                expect.objectContaining({
                    success: true,
                    idpIssuer: "https://idp.example/entity",
                    entryPoint: "https://idp.example/sso",
                }),
            );
            expect(seen).toEqual(["/metadata"]);
        });

        it("follows an identity provider that moved its metadata", async () => {
            await expect(
                fetchAndParseMetadata(`http://127.0.0.1:${port}/moved`),
            ).resolves.toEqual(
                expect.objectContaining({
                    success: true,
                    idpIssuer: "https://idp.example/entity",
                }),
            );
            expect(seen).toEqual(["/moved", "/metadata"]);
        });

        it("judges every address it is pointed to like the first", async () => {
            await expect(
                fetchAndParseMetadata(`http://127.0.0.1:${port}/to-link-local`),
            ).resolves.toEqual({
                success: false,
                error: "Failed to fetch metadata",
            });
            expect(seen).toEqual(["/to-link-local"]);
        });

        it("follows no scheme but http and https", async () => {
            await expect(
                fetchAndParseMetadata(`http://127.0.0.1:${port}/to-file`),
            ).resolves.toEqual({
                success: false,
                error: "Failed to fetch metadata",
            });
        });

        it("stops after three moves", async () => {
            await expect(
                fetchAndParseMetadata(`http://127.0.0.1:${port}/r4`),
            ).resolves.toEqual({
                success: false,
                error: "Failed to fetch metadata",
            });
            expect(seen).toEqual(["/r4", "/r3", "/r2", "/r1"]);
        });
    });

    it("logs the reason of a failed fetch, not the error object", async () => {
        const logged = jest.spyOn(console, "error");

        await fetchAndParseMetadata(`http://127.0.0.1:${port}/metadata`);

        expect(logged).toHaveBeenCalledTimes(1);
        for (const argument of logged.mock.calls[0]) {
            expect(typeof argument).toBe("string");
        }
    });

    it("refuses any scheme but http and https", async () => {
        await expect(
            fetchAndParseMetadata("file:///etc/hosts"),
        ).resolves.toEqual({
            success: false,
            error: "Failed to fetch metadata",
        });
    });
});

describe("metadataAddressFilter", () => {
    /** The error of a request through the filter, or null when it dialed. */
    const refusal = (url: string, selfHostedInstall: boolean) =>
        new Promise<string>((resolve, reject) => {
            const req = get(
                url,
                {
                    agent: useAgent(
                        "http://metadata",
                        metadataAddressFilter(selfHostedInstall),
                    ),
                    // Never dial: an address the filter lets through is
                    // reported as such instead of being connected to.
                    lookup: () => reject(new Error(`dialed ${url}`)),
                },
                () => reject(new Error(`answered ${url}`)),
            );
            req.on("error", (error) => resolve(error.message));
        });

    it.each([
        ["http://127.0.0.1:9/"],
        ["http://10.0.0.5:9/"],
        ["http://192.168.1.10:9/"],
        ["http://169.254.169.254/latest/meta-data/"],
        ["http://[::1]:9/"],
        ["http://[fd00:ec2::254]/"],
        ["http://0.0.0.0:9/"],
    ])("refuses %s on cloud", async (url) => {
        await expect(refusal(url, false)).resolves.toMatch(/is not allowed/);
    });

    it.each([
        ["http://169.254.169.254/latest/meta-data/"],
        ["http://169.254.170.2/"],
        ["http://[::ffff:169.254.169.254]/"],
        ["http://[fe80::1]/"],
        ["http://[fd00:ec2::254]/"],
        ["http://0.0.0.0:9/"],
    ])(
        "refuses the link-local address %s on a self-hosted install",
        async (url) => {
            await expect(refusal(url, true)).resolves.toMatch(/is not allowed/);
        },
    );
});
