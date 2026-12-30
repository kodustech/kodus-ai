import { z } from "zod";

import {
    BLOCKED_CUSTOM_HEADERS,
    CONTROL_CHARS,
    MAX_CUSTOM_HEADERS,
    MAX_CUSTOM_HEADERS_BYTES,
    MAX_HEADER_NAME_LENGTH,
    MAX_HEADER_VALUE_LENGTH,
    NON_PRINTABLE_ASCII,
    RFC7230_TOKEN,
} from "@libs/llm/custom-headers-policy";
import { refineProviderCredentials } from "./credential-config";

export {
    BLOCKED_CUSTOM_HEADERS,
    MAX_CUSTOM_HEADERS,
    MAX_CUSTOM_HEADERS_BYTES,
};

const utf8ByteLength = (value: string): number =>
    new TextEncoder().encode(value).length;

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
        if (
            row.name.length > MAX_HEADER_NAME_LENGTH ||
            !RFC7230_TOKEN.test(row.name)
        ) {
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
        if (trimmed.length > MAX_HEADER_VALUE_LENGTH) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ["value"],
                message: `Header value must be ${MAX_HEADER_VALUE_LENGTH} characters or fewer`,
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
        let totalBytes = 0;
        rows.forEach((row, idx) => {
            const name = row.name.trim();
            const lower = name.toLowerCase();
            if (!lower) return;
            if (seen.has(lower)) {
                ctx.addIssue({
                    code: z.ZodIssueCode.custom,
                    path: [idx, "name"],
                    message: `Duplicate header "${name}"`,
                });
                return;
            }
            seen.set(lower, idx);
            totalBytes += utf8ByteLength(name);
            const trimmedVal = row.value.trim();
            if (trimmedVal) {
                totalBytes += utf8ByteLength(trimmedVal);
            }
        });
        if (totalBytes > MAX_CUSTOM_HEADERS_BYTES) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `Custom headers exceed maximum combined size of ${MAX_CUSTOM_HEADERS_BYTES} bytes`,
            });
        }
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
