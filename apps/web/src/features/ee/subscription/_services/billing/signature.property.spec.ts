import {
    BILLING_SIGNATURE_HEADER,
    BILLING_TIMESTAMP_HEADER,
    billingSignatureHeaders,
} from "@libs/common/utils/billing-signature";
import * as fc from "fast-check";

import {
    billingSignatureHeader,
    SIGNATURE_HEADER,
    TIMESTAMP_HEADER,
} from "./signature";

const RUNS = { numRuns: 200 };

const pairs = fc.array(
    fc.tuple(
        fc.stringMatching(/^[a-zA-Z]{1,6}$/),
        fc.string({ maxLength: 12 }),
    ),
    { maxLength: 5 },
);
// Surrounding whitespace is covered separately, by its own known-gap test.
const secretArb = fc
    .string({ minLength: 1, maxLength: 40 })
    .filter((s) => s === s.trim());
const methodArb = fc.constantFrom("get", "GET", "Post", "POST", "DELETE");
const pathArb = fc
    .array(fc.stringMatching(/^[a-z0-9-]{1,8}$/), {
        minLength: 1,
        maxLength: 3,
    })
    .map((parts) => `credits/${parts.join("/")}`);

const withEnv = <T>(
    env: Record<string, string | undefined>,
    fn: () => T,
): T => {
    const keys = Object.keys(env);
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    for (const k of keys) {
        if (env[k] === undefined) delete process.env[k];
        else process.env[k] = env[k];
    }
    try {
        return fn();
    } finally {
        for (const k of keys) {
            if (saved[k] === undefined) delete process.env[k];
            else process.env[k] = saved[k];
        }
    }
};

describe("web billing signer (properties)", () => {
    it("uses the same header names as the API signer", () => {
        expect(SIGNATURE_HEADER).toBe(BILLING_SIGNATURE_HEADER);
        expect(TIMESTAMP_HEADER).toBe(BILLING_TIMESTAMP_HEADER);
    });

    it("signs byte-for-byte what the API signer signs for the same request", async () => {
        await fc.assert(
            fc.property(
                secretArb,
                methodArb,
                pathArb,
                pairs,
                fc.string({ maxLength: 60 }),
                fc.integer({ min: 0, max: 2 ** 41 }),
                (secret, method, path, entries, body, now) => {
                    const query = new URLSearchParams(entries).toString();
                    const relative = query ? `${path}?${query}` : path;
                    const web = withEnv(
                        {
                            API_BILLING_WEBHOOK_SECRET: secret,
                            API_CREDITS_SERVICE_TOKEN: undefined,
                        },
                        () =>
                            billingSignatureHeader(method, relative, body, now),
                    );
                    const api = billingSignatureHeaders({
                        secret,
                        method,
                        path: `/api/billing/${path}`,
                        query,
                        rawBody: body,
                        now,
                    });
                    expect(web).toEqual(api);
                },
            ),
            RUNS,
        );
    });

    it("signs the query the same whatever the order of its parameters", async () => {
        await fc.assert(
            fc.property(secretArb, pathArb, pairs, (secret, path, entries) => {
                fc.pre(
                    new Set(entries.map(([k]) => k)).size === entries.length,
                );
                const sign = (list: Array<[string, string]>) =>
                    withEnv(
                        {
                            API_BILLING_WEBHOOK_SECRET: secret,
                            API_CREDITS_SERVICE_TOKEN: undefined,
                        },
                        () =>
                            billingSignatureHeader(
                                "GET",
                                `${path}?${new URLSearchParams(list)}`,
                                "",
                                7,
                            ),
                    );
                expect(sign(entries)).toEqual(sign([...entries].reverse()));
            }),
            RUNS,
        );
    });

    it("sends no headers when neither secret is set", async () => {
        await fc.assert(
            fc.property(methodArb, pathArb, (method, path) => {
                const headers = withEnv(
                    {
                        API_BILLING_WEBHOOK_SECRET: undefined,
                        API_CREDITS_SERVICE_TOKEN: undefined,
                    },
                    () => {
                        const spy = jest
                            .spyOn(console, "error")
                            .mockImplementation(() => undefined);
                        try {
                            return billingSignatureHeader(method, path);
                        } finally {
                            spy.mockRestore();
                        }
                    },
                );
                expect(headers).toEqual({});
            }),
            { numRuns: 30 },
        );
    });

    it("prefers the credits service token over the webhook secret", async () => {
        await fc.assert(
            fc.property(secretArb, secretArb, (token, webhook) => {
                fc.pre(token !== webhook);
                const sign = (env: Record<string, string | undefined>) =>
                    withEnv(env, () =>
                        billingSignatureHeader("GET", "credits/a", "", 1),
                    );
                expect(
                    sign({
                        API_CREDITS_SERVICE_TOKEN: token,
                        API_BILLING_WEBHOOK_SECRET: webhook,
                    }),
                ).toEqual(
                    sign({
                        API_CREDITS_SERVICE_TOKEN: token,
                        API_BILLING_WEBHOOK_SECRET: undefined,
                    }),
                );
            }),
            RUNS,
        );
    });

    it("signs with the same trimmed secret as the API when it has surrounding whitespace", async () => {
        await fc.assert(
            fc.property(
                fc.constantFrom("s3cret\n", " s3cret", "s3cret "),
                (secret) => {
                    const web = withEnv(
                        {
                            API_BILLING_WEBHOOK_SECRET: secret,
                            API_CREDITS_SERVICE_TOKEN: undefined,
                        },
                        () => billingSignatureHeader("GET", "credits/a", "", 1),
                    );
                    const api = billingSignatureHeaders({
                        secret,
                        method: "GET",
                        path: "/api/billing/credits/a",
                        now: 1,
                    });
                    expect(web).toEqual(api);
                },
            ),
            { numRuns: 10 },
        );
    });
});
