import { z } from "zod";

import { refineProviderCredentials } from "./credential-config";

const RFC7230_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\r\n\x00-\x1f\x7f]/;
const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/;

export const BLOCKED_CUSTOM_HEADERS = new Set([
    "host",
    "authorization",
    "x-api-key",
    "content-length",
    "transfer-encoding",
    "connection",
    "keep-alive",
    "te",
    "trailer",
    "upgrade",
    "proxy-authorization",
    "proxy-connection",
    "content-type",
    "x-kodus-signature",
    "x-kodus-timestamp",
]);

export const MAX_CUSTOM_HEADERS = 10;

export const customHeaderRowSchema = z
    .object({
        name: z.string().trim(),
        value: z.string(),
        saved: z.boolean().optional(),
    })
    .superRefine((row, ctx) => {
        if (!row.name) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["name"],
                message: "Header name is required",
            });
            return;
        }
        if (row.name.length > 128 || !RFC7230_TOKEN.test(row.name)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["name"],
                message: `Invalid header name "${row.name}"`,
            });
            return;
        }
        if (BLOCKED_CUSTOM_HEADERS.has(row.name.toLowerCase())) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["name"],
                message: `"${row.name}" is reserved and cannot be overridden`,
            });
            return;
        }
        if (CONTROL_CHARS.test(row.value)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["value"],
                message: "Control characters are not allowed",
            });
            return;
        }
        const trimmed = row.value.trim();
        if (!trimmed) {
            if (!row.saved) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: ["value"],
                    message: "Header value is required",
                });
            }
            return;
        }
        if (trimmed.length > 1024) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["value"],
                message: "Header value must be 1024 characters or fewer",
            });
            return;
        }
        if (NON_PRINTABLE_ASCII.test(trimmed)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["value"],
                message: "Only printable ASCII characters are allowed",
            });
        }
    });

export const customHeadersArraySchema = z
    .array(customHeaderRowSchema)
    .max(
        MAX_CUSTOM_HEADERS,
        `At most ${MAX_CUSTOM_HEADERS} custom headers are allowed`,
    )
    .superRefine((rows, ctx) => {
        const seen = new Map<string, number>();
        rows.forEach((row, idx) => {
            const lower = row.name.trim().toLowerCase();
            if (!lower) return;
            if (seen.has(lower)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [idx, "name"],
                    message: `Duplicate header "${row.name.trim()}"`,
                });
            } else {
                seen.set(lower, idx);
            }
        });
    });

export type CustomHeaderRow = z.infer<typeof customHeaderRowSchema>;

/** Convert stored (server-masked) customHeaders settings to form rows. */
export function customHeadersRecordToRows(raw: unknown): CustomHeaderRow[] {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    return Object.entries(raw as Record<string, unknown>)
        .filter(([, value]) => typeof value === "string" && value.length > 0)
        .map(([name]) => ({ name, value: "", saved: true }));
}

/**
 * Convert form rows to the save payload map.
 * Saved rows left blank emit `••••` so the server preserves their encrypted
 * ciphertext instead of wiping or overwriting them with plaintext.
 */
export function customHeadersRowsToSaveRecord(
    rows: CustomHeaderRow[] | undefined | null,
): Record<string, string> | undefined {
    if (!rows || rows.length === 0) return undefined;
    const out: Record<string, string> = {};
    for (const row of rows) {
        const name = row.name.trim();
        if (!name) continue;
        const value = row.value.trim();
        if (value) {
            out[name] = value;
        } else if (row.saved) {
            out[name] = "••••";
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Convert form rows to plaintext headers for the unsaved connection probe.
 * Excludes saved-but-blank rows (masks are never sent to upstream providers).
 */
export function customHeadersRowsToPlainRecord(
    rows: CustomHeaderRow[] | undefined | null,
): Record<string, string> | undefined {
    if (!rows || rows.length === 0) return undefined;
    const out: Record<string, string> = {};
    for (const row of rows) {
        const name = row.name.trim();
        const value = row.value.trim();
        if (name && value) {
            out[name] = value;
        }
    }
    return Object.keys(out).length > 0 ? out : undefined;
}

const baseFields = {
    provider: z.string().trim().min(1),
    model: z.string().trim().min(1),
    baseURL: z.url().nullable().optional(),
    temperature: z.number().min(0).max(2).nullable().optional(),
    maxInputTokens: z.number().int().min(0).nullable().optional(),
    maxConcurrentRequests: z.number().int().min(0).nullable().optional(),
    maxOutputTokens: z.number().int().min(0).nullable().optional(),
    reasoningEffort: z
        .enum(["none", "low", "medium", "high", "custom"])
        .nullable()
        .optional(),
    reasoningConfigOverride: z.string().nullable().optional(),
    openrouterProviderOrder: z.array(z.string()).nullable().optional(),
    openrouterAllowFallbacks: z.boolean().nullable().optional(),
    vertexLocation: z.string().trim().nullable().optional(),
    awsBearerToken: z.string().trim().nullable().optional(),
    awsAccessKeyId: z.string().trim().nullable().optional(),
    awsSecretAccessKey: z.string().trim().nullable().optional(),
    awsRegion: z.string().trim().nullable().optional(),
    awsSessionToken: z.string().trim().nullable().optional(),
    customHeaders: customHeadersArraySchema.optional().default([]),
};

/**
 * Create schema: requires credentials for the active provider.
 * - amazon_bedrock: awsAccessKeyId + awsSecretAccessKey required
 * - everything else: apiKey required
 */
export const createKeySchema = z
    .object({
        ...baseFields,
        apiKey: z.string().trim().optional().default(""),
    })
    .superRefine((data, ctx) => {
        // A provider with bespoke credential rules (registered in
        // credential-config) validates itself; if it handled things, skip the
        // default. Everything else just needs an API key.
        if (refineProviderCredentials(data, ctx)) return;
        if (!data.apiKey?.trim()) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["apiKey"],
                message: "API key is required",
            });
        }
    });

export const editKeySchema = z.object({
    ...baseFields,
    apiKey: z.string().trim().optional().default(""),
});

export type EditKeyForm = z.infer<typeof editKeySchema>;
