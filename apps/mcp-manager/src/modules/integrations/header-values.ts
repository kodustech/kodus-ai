import { StringRecordDto } from '../../common/dto';

/**
 * A custom integration's headers often carry a credential (an Authorization
 * or API key header), so a response names them without their values, like
 * the integration's other stored credentials. The values are only read from
 * the store, by the calls to the server.
 */
export function withoutHeaderValues(
    headers: Record<string, string> | null | undefined,
): Record<string, string> | undefined {
    if (!headers || typeof headers !== 'object') {
        return headers ?? undefined;
    }
    return Object.fromEntries(Object.keys(headers).map((key) => [key, '']));
}

/** Whether two server addresses point at the same origin. */
function sameOrigin(a: string | undefined, b: string | undefined): boolean {
    try {
        return !!a && !!b && new URL(a).origin === new URL(b).origin;
    } catch {
        return false;
    }
}

/**
 * The edit form gets the header names back with empty values, so a header
 * sent empty under a name already stored keeps the stored value; a header
 * left out is removed, and one sent with a value replaces it. Stored values
 * stay only with the server they were saved for: when the edit points the
 * integration at another origin, every header must be entered again.
 */
export function keepStoredHeaderValues(
    sent: StringRecordDto[] | undefined,
    stored: Record<string, string> | null | undefined,
    servers?: { storedBaseUrl?: string; sentBaseUrl?: string },
): StringRecordDto[] | undefined {
    if (!sent || !stored) {
        return sent;
    }
    if (servers && !sameOrigin(servers.storedBaseUrl, servers.sentBaseUrl)) {
        return sent;
    }
    return sent.map(({ key, value }) =>
        value === '' && Object.hasOwn(stored, key)
            ? { key, value: stored[key] }
            : { key, value },
    );
}
