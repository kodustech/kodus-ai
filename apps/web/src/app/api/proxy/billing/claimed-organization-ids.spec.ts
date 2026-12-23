import {
    claimedOrganizationIds,
    INVALID_ORGANIZATION_ID,
    namesTheOrganization,
} from "./claimed-organization-ids";

describe("claimedOrganizationIds", () => {
    it("reads the tenant of a portal path the way billing will", () => {
        expect(
            claimedOrganizationIds("/portal%5Corg-b%5Cteam-1", "", ""),
        ).toEqual(["org-b"]);
    });

    it("never matches a path that is still encoded after the decoding limit", () => {
        // "/" encoded once, then "%" encoded five more times.
        const ids = claimedOrganizationIds(
            "/portal%252525252Forg-b/team-1",
            "",
            "",
        );

        expect(ids).toEqual([INVALID_ORGANIZATION_ID]);
    });

    it("never matches a body that is not JSON", () => {
        const ids = claimedOrganizationIds(
            "/assign-license",
            "",
            "organizationId=org-a&teamId=t",
        );

        expect(ids).toEqual([INVALID_ORGANIZATION_ID]);
    });

    it("reads the organizationId of a JSON body", () => {
        expect(
            claimedOrganizationIds(
                "/migrate-to-free",
                "",
                JSON.stringify({
                    organizationId: "org-a",
                    note: "&organizationId=org-b",
                }),
            ),
        ).toEqual(["org-a"]);
    });
});

describe("namesTheOrganization", () => {
    const ORG = "org-mine";
    const names = (
        method: string,
        upstreamPath: string,
        search = "",
        body: unknown = "",
    ) =>
        namesTheOrganization(
            {
                method,
                upstreamPath,
                search,
                rawBody: typeof body === "string" ? body : JSON.stringify(body),
            },
            ORG,
        );

    it.each([
        ["a read naming it in the query", "GET", "/validate-org-license", `?organizationId=${ORG}&teamId=t`, ""],
        ["the portal path", "GET", `/portal/${ORG}/t`, "", ""],
        ["a write naming it in the body", "POST", "/assign-license", "", { organizationId: ORG, teamId: "t" }],
    ])("takes %s", (_label, method, path, search, body) => {
        expect(names(method, path, search, body)).toBe(true);
    });

    it.each([
        ["a read naming none", "GET", "/users-with-license", "?teamId=t", ""],
        ["a write naming none", "POST", "/trial", "", { teamId: "t" }],
        ["a write naming it only in the query", "POST", "/trial", `?organizationId=${ORG}`, { teamId: "t" }],
        ["a leading-bracket key", "GET", "/validate-org-license", "?[organizationId]=org-b", ""],
        ["an encoded leading-bracket key", "GET", "/validate-org-license", "?%5BorganizationId%5D=org-b", ""],
        ["its own id beside a bracketed one", "GET", "/validate-org-license", `?organizationId=${ORG}&[organizationId]=org-b`, ""],
        ["the id twice", "GET", "/validate-org-license", `?organizationId=${ORG}&organizationId=${ORG}`, ""],
        ["another organization", "GET", "/validate-org-license", "?organizationId=org-b", ""],
        ["another organization's portal", "GET", "/portal/org-b/t", `?organizationId=${ORG}`, ""],
        ["a body that is a list", "POST", "/trial", "", [{ organizationId: ORG }]],
        ["a body with a prototype key", "POST", "/trial", "", `{"organizationId":"${ORG}","__proto__":{"organizationId":"org-b"}}`],
        ["a body that is not JSON", "POST", "/trial", "", `organizationId=${ORG}`],
        ["an id that is not text", "POST", "/trial", "", { organizationId: [ORG] }],
    ])("refuses %s", (_label, method, path, search, body) => {
        expect(names(method, path, search, body)).toBe(false);
    });
});
