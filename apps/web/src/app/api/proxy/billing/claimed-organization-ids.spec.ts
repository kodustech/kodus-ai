import { claimedOrganizationIds } from "./claimed-organization-ids";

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

        expect(ids).toHaveLength(1);
        expect(ids[0]).not.toBe("org-b");
        expect(ids[0]).toContain("invalid-organizationId");
    });

    it("never matches a body that is not JSON", () => {
        const ids = claimedOrganizationIds(
            "/assign-license",
            "",
            "organizationId=org-a&teamId=t",
        );

        expect(ids).toHaveLength(1);
        expect(ids[0]).toContain("invalid-organizationId");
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
