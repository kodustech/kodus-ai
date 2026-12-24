/**
 * What of the API Kody may reach on a member's behalf.
 *
 * The member's own role still decides every call: these lists only take out
 * what does not belong in a conversation, whoever asks. Secrets, sign-in and
 * money stay on their screens, and the agent does not call itself.
 */

const BLOCKED_PREFIXES = [
    '/agent',
    '/auth',
    '/chat/link',
    '/cli',
    '/code-management/auth-integration',
    '/code-management/finish-onboarding',
    '/credits',
    '/github',
    '/integration/clone-integration',
    '/internal',
    '/license',
    '/mcp',
    '/organization-parameters/delete-byok-config',
    '/organization-parameters/list-models',
    '/organization-parameters/test-byok',
    '/organization-parameters/test-byok-model',
    '/pull-requests/backfill',
    '/runtime/cells',
    '/runtime/organization-data',
    '/runtime/previews/{previewId}/grant',
    '/runtime/public',
    '/runtime/secrets',
    '/sandbox-capacity',
    '/sso-config',
    '/teams/{teamId}/cli-keys',
    '/user',
];

/** An environment's variables and the values bound to them. */
const BLOCKED_PATTERNS = [
    /^\/runtime\/environments\/\{[^}]+\}\/configuration(\/|$)/,
    // Open-ended event streams: they never finish answering.
    /\/(stream|events)$/,
];

/** Reads that are a POST only so a list travels in the body. */
const READS_BY_POST = new Set([
    '/runtime/pull-request-runs',
    '/user-log/code-review-settings/search',
]);

export function isReachable(path: string): boolean {
    const blocked = BLOCKED_PREFIXES.some(
        (prefix) => path === prefix || path.startsWith(`${prefix}/`),
    );
    return !blocked && !BLOCKED_PATTERNS.some((p) => p.test(path));
}

export function changesSomething(method: string, path: string): boolean {
    if (method === 'GET') return false;
    return !(method === 'POST' && READS_BY_POST.has(path));
}

const SECRET_KEY =
    /^(.*[_-])?(pass(word|phrase)?|secrets?|token|credentials?|private[_-]?key|api[_-]?keys?|authorization)$/i;

/** `apiKey`, `accessToken`, `client_secret`: named as a secret, in any case. */
export function isSecretKey(key: string): boolean {
    return SECRET_KEY.test(key.replace(/([a-z0-9])([A-Z])/g, '$1_$2'));
}

/** The path of the first field named as a secret, at any depth. */
export function findSecretField(
    value: unknown,
    at: string[] = [],
): string | undefined {
    if (!value || typeof value !== 'object') return undefined;
    for (const [key, child] of Object.entries(value)) {
        const here = Array.isArray(value) ? at : [...at, key];
        if (
            !Array.isArray(value) &&
            isSecretKey(key) &&
            child !== null &&
            child !== undefined &&
            child !== ''
        ) {
            return here.join('.');
        }
        const nested = findSecretField(child, here);
        if (nested) return nested;
    }
    return undefined;
}

/** An answer without the values of its secret fields. */
export function withoutSecrets(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutSecrets);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(
        Object.entries(value).map(([key, child]) => [
            key,
            isSecretKey(key) &&
            child !== null &&
            typeof child !== 'boolean' &&
            typeof child !== 'number'
                ? '[hidden]'
                : withoutSecrets(child),
        ]),
    );
}
