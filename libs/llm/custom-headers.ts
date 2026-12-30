/**
 * Custom HTTP headers for BYOK and self-hosted LLM providers (issue #3266).
 *
 * Dependency-free leaf module (mirrors opencode-go.ts / base-url-hygiene.ts):
 * validates header names/values/bounds, blocks reserved & SDK-owned headers,
 * expands the `{{session_id}}` placeholder using the shared opaque hashed/HMAC
 * session id helper, parses `API_LLM_CUSTOM_HEADERS`, and merges custom headers
 * with provider defaults (case-insensitive dedupe, user header wins).
 *
 * Never echoes header values in thrown error messages.
 */
import { deriveSlotSessionId, type OpenCodeSessionInput } from './opencode-go';

export const MAX_CUSTOM_HEADERS = 10;
export const MAX_HEADER_NAME_LENGTH = 128;
export const MAX_HEADER_VALUE_LENGTH = 1024;
export const MAX_CUSTOM_HEADERS_BYTES = 4096;
export const SESSION_ID_PLACEHOLDER = '{{session_id}}';
export const ENV_CUSTOM_HEADERS_VAR = 'API_LLM_CUSTOM_HEADERS';

/** RFC 7230 token characters for HTTP header field names. */
const RFC7230_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** CR, LF, NUL, and ASCII control characters (rejected anywhere in raw value). */
// oxlint-disable-next-line no-control-regex
const CONTROL_CHARS = /[\r\n\x00-\x1f\x7f]/;

/** Printable ASCII field value (SP 0x20 through '~' 0x7e). */
const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/;

/**
 * Reserved, hop-by-hop, auth, and SDK/platform-owned headers that custom
 * header configuration must never override (compared case-insensitively).
 */
export const BLOCKED_CUSTOM_HEADERS: ReadonlySet<string> = new Set([
    'host',
    'authorization',
    'x-api-key',
    'content-length',
    'transfer-encoding',
    'connection',
    'keep-alive',
    'te',
    'trailer',
    'upgrade',
    'proxy-authorization',
    'proxy-connection',
    'content-type',
    'x-kodus-signature',
    'x-kodus-timestamp',
]);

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
 * Validate a custom headers map without echoing any header value.
 * Returns a clean shallow copy with trimmed values and original name casing.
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
    const seenLower = new Map<string, string>();
    let totalBytes = 0;

    for (const [name, rawValue] of entries) {
        if (!name || name.length > MAX_HEADER_NAME_LENGTH) {
            throw new CustomHeaderValidationError(
                `Invalid custom header name "${name}": must be 1–${MAX_HEADER_NAME_LENGTH} characters.`,
            );
        }
        if (!RFC7230_TOKEN.test(name)) {
            throw new CustomHeaderValidationError(
                `Invalid custom header name "${name}": must match RFC 7230 token syntax.`,
            );
        }

        const lower = name.toLowerCase();
        if (BLOCKED_CUSTOM_HEADERS.has(lower)) {
            throw new CustomHeaderValidationError(
                `Custom header "${name}" is reserved or SDK-owned and cannot be overridden.`,
            );
        }
        if (seenLower.has(lower)) {
            throw new CustomHeaderValidationError(
                `Duplicate custom header "${name}" (matches "${seenLower.get(lower)}" case-insensitively).`,
            );
        }
        seenLower.set(lower, name);

        if (typeof rawValue !== 'string') {
            throw new CustomHeaderValidationError(
                `Custom header "${name}" must have a string value.`,
            );
        }
        if (CONTROL_CHARS.test(rawValue)) {
            throw new CustomHeaderValidationError(
                `Custom header "${name}" contains forbidden control characters.`,
            );
        }

        const value = rawValue.trim();
        if (!value) {
            throw new CustomHeaderValidationError(
                `Custom header "${name}" cannot be empty.`,
            );
        }
        if (value.length > MAX_HEADER_VALUE_LENGTH) {
            throw new CustomHeaderValidationError(
                `Custom header "${name}" exceeds maximum value length of ${MAX_HEADER_VALUE_LENGTH} characters.`,
            );
        }
        if (NON_PRINTABLE_ASCII.test(value)) {
            throw new CustomHeaderValidationError(
                `Custom header "${name}" contains non-printable ASCII characters.`,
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
 * malformed or invalid, never echoing header values.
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
