/**
 * Custom HTTP headers for BYOK and self-hosted LLM providers (issue #3266).
 *
 * Dependency-free leaf module (mirrors opencode-go.ts / base-url-hygiene.ts):
 * validates header names/values/bounds, blocks reserved & SDK-owned headers,
 * expands the `{{session_id}}` placeholder using the shared opaque hashed/HMAC
 * session id helper, parses `API_LLM_CUSTOM_HEADERS`, gates default provider
 * hosts, and merges custom headers with provider defaults (case-insensitive
 * dedupe, user header wins).
 *
 * Never echoes untrusted header names or values in thrown error messages.
 */
import { deriveSlotSessionId, type OpenCodeSessionInput } from './opencode-go';
import {
    BLOCKED_CUSTOM_HEADERS,
    CONTROL_CHARS,
    ENV_CUSTOM_HEADERS_VAR,
    MAX_CUSTOM_HEADERS,
    MAX_CUSTOM_HEADERS_BYTES,
    MAX_HEADER_NAME_LENGTH,
    MAX_HEADER_VALUE_LENGTH,
    NON_PRINTABLE_ASCII,
    RFC7230_TOKEN,
    SESSION_ID_PLACEHOLDER,
} from './custom-headers-policy';

export {
    BLOCKED_CUSTOM_HEADERS,
    ENV_CUSTOM_HEADERS_VAR,
    MAX_CUSTOM_HEADERS,
    MAX_CUSTOM_HEADERS_BYTES,
    MAX_HEADER_NAME_LENGTH,
    MAX_HEADER_VALUE_LENGTH,
    SESSION_ID_PLACEHOLDER,
};

export class CustomHeaderValidationError extends Error {
    public readonly code = 'CONFIG_INVALID';

    constructor(message: string) {
        super(message);
        this.name = 'CustomHeaderValidationError';
    }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
    return (
        typeof value === 'object' &&
        value !== null &&
        !Array.isArray(value) &&
        Object.getPrototypeOf(value) === Object.prototype
    );
}

/**
 * Return true when `baseURL` points at a custom endpoint rather than the
 * provider's own default host (`api.openai.com` / `api.anthropic.com`).
 * Custom headers are never attached to default provider hosts, even when a
 * user explicitly sets `baseURL` to `https://api.openai.com/v1` or
 * `https://api.anthropic.com`.
 */
export function isCustomHeaderTargetUrl(
    provider: 'openai' | 'anthropic',
    baseURL?: string,
): boolean {
    if (!baseURL) return false;
    let parsed: URL;
    try {
        parsed = new URL(baseURL);
    } catch {
        return false;
    }
    const host = parsed.hostname.toLowerCase();
    const defaultHost =
        provider === 'openai' ? 'api.openai.com' : 'api.anthropic.com';
    return host !== defaultHost;
}

/**
 * Validate a custom headers map without echoing any untrusted header name or
 * value. Returns a clean shallow copy with trimmed values and original name
 * casing.
 */
export function validateCustomHeaders(raw: unknown): Record<string, string> {
    if (raw === undefined || raw === null) {
        return {};
    }
    if (!isPlainObject(raw)) {
        throw new CustomHeaderValidationError(
            'Custom headers must be a plain JSON object mapping header names to string values.',
        );
    }

    const entries = Object.entries(raw);
    if (entries.length > MAX_CUSTOM_HEADERS) {
        throw new CustomHeaderValidationError(
            `Custom headers exceed maximum count of ${MAX_CUSTOM_HEADERS}.`,
        );
    }

    const result: Record<string, string> = {};
    const seenLower = new Map<string, number>();
    let totalBytes = 0;

    for (let i = 0; i < entries.length; i++) {
        const [name, rawValue] = entries[i];
        const label = `Custom header #${i + 1}`;

        if (!name || name.length > MAX_HEADER_NAME_LENGTH) {
            throw new CustomHeaderValidationError(
                `${label} has an invalid name length: must be 1–${MAX_HEADER_NAME_LENGTH} characters.`,
            );
        }
        if (!RFC7230_TOKEN.test(name)) {
            throw new CustomHeaderValidationError(
                `${label} has an invalid name: must match RFC 7230 token syntax.`,
            );
        }

        const lower = name.toLowerCase();
        if (BLOCKED_CUSTOM_HEADERS.has(lower)) {
            throw new CustomHeaderValidationError(
                `${label} uses a reserved or SDK-owned header name and cannot be overridden.`,
            );
        }
        if (seenLower.has(lower)) {
            throw new CustomHeaderValidationError(
                `${label} duplicates custom header #${seenLower.get(lower)} (case-insensitive).`,
            );
        }
        seenLower.set(lower, i + 1);

        if (typeof rawValue !== 'string') {
            throw new CustomHeaderValidationError(
                `${label} must have a string value.`,
            );
        }
        if (CONTROL_CHARS.test(rawValue)) {
            throw new CustomHeaderValidationError(
                `${label} contains forbidden control characters.`,
            );
        }

        const value = rawValue.trim();
        if (!value) {
            throw new CustomHeaderValidationError(`${label} cannot be empty.`);
        }
        if (value.length > MAX_HEADER_VALUE_LENGTH) {
            throw new CustomHeaderValidationError(
                `${label} exceeds maximum value length of ${MAX_HEADER_VALUE_LENGTH} characters.`,
            );
        }
        if (NON_PRINTABLE_ASCII.test(value)) {
            throw new CustomHeaderValidationError(
                `${label} contains non-printable ASCII characters.`,
            );
        }

        totalBytes +=
            Buffer.byteLength(name, 'utf8') + Buffer.byteLength(value, 'utf8');
        if (totalBytes > MAX_CUSTOM_HEADERS_BYTES) {
            throw new CustomHeaderValidationError(
                `Custom headers exceed maximum combined size of ${MAX_CUSTOM_HEADERS_BYTES} bytes.`,
            );
        }

        result[name] = value;
    }

    return result;
}

/**
 * Expand `{{session_id}}` anywhere inside custom header values using the
 * shared deterministic opaque 32-hex session id helper. Lazily computes the
 * session id so headers without `{{session_id}}` do not require `API_CRYPTO_KEY`.
 */
export function resolveCustomHeaders(
    headers: Record<string, string> | undefined,
    sessionInput: OpenCodeSessionInput,
): Record<string, string> | undefined {
    if (!headers) return undefined;
    const entries = Object.entries(headers);
    if (entries.length === 0) return undefined;

    let sessionId: string | undefined;
    const resolved: Record<string, string> = {};
    for (const [name, value] of entries) {
        if (value.includes(SESSION_ID_PLACEHOLDER)) {
            if (!sessionId) {
                sessionId = deriveSlotSessionId(
                    sessionInput,
                    'custom header session id',
                );
            }
            resolved[name] = value.replaceAll(
                SESSION_ID_PLACEHOLDER,
                sessionId,
            );
        } else {
            resolved[name] = value;
        }
    }
    return resolved;
}

/**
 * Merge auto-generated provider headers (e.g. `x-opencode-session`) with
 * explicit user custom headers. Deduplicates case-insensitively with explicit
 * user headers taking precedence.
 */
export function mergeCustomHeaders(
    defaults: Record<string, string> | undefined,
    custom: Record<string, string> | undefined,
): Record<string, string> | undefined {
    const out: Record<string, string> = {};
    const keyByLower = new Map<string, string>();

    const apply = (source: Record<string, string> | undefined) => {
        if (!source) return;
        for (const [name, value] of Object.entries(source)) {
            const lower = name.toLowerCase();
            const existingKey = keyByLower.get(lower);
            if (existingKey && existingKey !== name) {
                delete out[existingKey];
            }
            keyByLower.set(lower, name);
            out[name] = value;
        }
    };

    apply(defaults);
    apply(custom);

    return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Parse and validate `API_LLM_CUSTOM_HEADERS` (optional JSON object mapping
 * header names to string values). Returns `undefined` when unset/blank.
 * Fails closed with `CustomHeaderValidationError` (code `CONFIG_INVALID`) when
 * malformed or invalid, never echoing untrusted names or values.
 */
export function parseEnvCustomHeaders(
    raw: string | undefined = process.env[ENV_CUSTOM_HEADERS_VAR],
): Record<string, string> | undefined {
    if (raw === undefined || raw.trim() === '') {
        return undefined;
    }

    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        throw new CustomHeaderValidationError(
            `${ENV_CUSTOM_HEADERS_VAR} must be valid JSON mapping header names to string values.`,
        );
    }

    const validated = validateCustomHeaders(parsed);
    return Object.keys(validated).length > 0 ? validated : undefined;
}
