import {
    customHeadersArraySchema,
    customHeadersRecordToRows,
    customHeadersRowsToPlainRecord,
    customHeadersRowsToSaveRecord,
    MAX_CUSTOM_HEADERS,
} from "./_types";

describe("BYOK custom headers form schema & helpers", () => {
    it("accepts valid custom header rows including {{session_id}}", () => {
        const parsed = customHeadersArraySchema.safeParse([
            { name: "CommandCode-Session-Id", value: "{{session_id}}" },
            { name: "X-Tenant", value: "acme" },
        ]);
        expect(parsed.success).toBe(true);
    });

    it("allows empty value only on saved rows (preserve ciphertext on edit)", () => {
        expect(
            customHeadersArraySchema.safeParse([
                { name: "CommandCode-Session-Id", value: "", saved: true },
            ]).success,
        ).toBe(true);
        expect(
            customHeadersArraySchema.safeParse([
                { name: "CommandCode-Session-Id", value: "", saved: false },
            ]).success,
        ).toBe(false);
    });

    it("rejects reserved headers, invalid RFC 7230 names, CRLF, duplicates, and >10 headers", () => {
        expect(
            customHeadersArraySchema.safeParse([
                { name: "Authorization", value: "Bearer xyz" },
            ]).success,
        ).toBe(false);
        expect(
            customHeadersArraySchema.safeParse([
                { name: "Bad Header", value: "ok" },
            ]).success,
        ).toBe(false);
        expect(
            customHeadersArraySchema.safeParse([
                { name: "X-Test", value: "line1\r\nline2" },
            ]).success,
        ).toBe(false);
        expect(
            customHeadersArraySchema.safeParse([
                { name: "X-Dup", value: "a" },
                { name: "x-dup", value: "b" },
            ]).success,
        ).toBe(false);
        const tooMany = Array.from(
            { length: MAX_CUSTOM_HEADERS + 1 },
            (_, i) => ({ name: `X-H-${i}`, value: "ok" }),
        );
        expect(customHeadersArraySchema.safeParse(tooMany).success).toBe(false);

        const tooLarge = Array.from({ length: 5 }, (_, i) => ({
            name: `X-Big-${i}`,
            value: "v".repeat(900),
        }));
        expect(customHeadersArraySchema.safeParse(tooLarge).success).toBe(
            false,
        );
    });

    it("converts between masked records, save records, and plain test records", () => {
        expect(
            customHeadersRecordToRows({
                "CommandCode-Session-Id": "••••",
                "X-Tenant": "ac...me",
            }),
        ).toEqual([
            { name: "CommandCode-Session-Id", value: "", saved: true },
            { name: "X-Tenant", value: "", saved: true },
        ]);

        const rows = [
            { name: "CommandCode-Session-Id", value: "", saved: true },
            { name: "X-New", value: "hello" },
        ];
        expect(customHeadersRowsToSaveRecord(rows)).toEqual({
            "CommandCode-Session-Id": "••••",
            "X-New": "hello",
        });
        expect(customHeadersRowsToPlainRecord(rows)).toEqual({
            "X-New": "hello",
        });
    });
});
