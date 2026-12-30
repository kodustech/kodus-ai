/**
 * Shared custom HTTP header policy (issue #3266).
 *
 * Zero-dependency, browser-safe leaf module (mirrors llm-tasks.ts) consumed by
 * both backend validation (`libs/llm/custom-headers.ts`) and the web BYOK form
 * (`apps/web/src/features/ee/byok/_components/_modals/edit-key/_types.ts`) so
 * limits, regexes, and blocked header names never drift across builds.
 */

export const MAX_CUSTOM_HEADERS = 10;
export const MAX_HEADER_NAME_LENGTH = 128;
export const MAX_HEADER_VALUE_LENGTH = 1024;
export const MAX_CUSTOM_HEADERS_BYTES = 4096;
export const SESSION_ID_PLACEHOLDER = '{{session_id}}';
export const ENV_CUSTOM_HEADERS_VAR = 'API_LLM_CUSTOM_HEADERS';

/** RFC 7230 token characters for HTTP header field names. */
export const RFC7230_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** CR, LF, NUL, and ASCII control characters (rejected anywhere in raw value). */
// oxlint-disable-next-line no-control-regex
export const CONTROL_CHARS = /[\r\n\x00-\x1f\x7f]/;

/** Printable ASCII field value (SP 0x20 through '~' 0x7e). */
export const NON_PRINTABLE_ASCII = /[^\x20-\x7e]/;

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
