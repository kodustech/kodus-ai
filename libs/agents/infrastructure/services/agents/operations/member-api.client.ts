import type { OperationRequest } from './operation-request';
import { withoutSecrets } from './operation-policy';

/** The session a call is made with: the member's, never Kody's own. */
export interface MemberSession {
    /** The `Authorization` header of the member's session. */
    authorization: string;
    /** The member's address, so the API's rate limit counts them. */
    ip?: string;
}

export interface OperationResult {
    ok: boolean;
    status: number;
    data: unknown;
}

const TIMEOUT_MS = 60_000;

/**
 * Calls this same API over HTTP as the member, so the session, tenant and role
 * guards of each route answer exactly as they do for the web app.
 */
export async function callAsMember(
    request: OperationRequest,
    session: MemberSession,
): Promise<OperationResult> {
    const response = await fetch(`${ownAddress()}${request.url}`, {
        method: request.method,
        headers: {
            authorization: session.authorization,
            accept: 'application/json',
            ...(session.ip ? { 'x-forwarded-for': session.ip } : {}),
            ...(request.body === undefined
                ? {}
                : { 'content-type': 'application/json' }),
        },
        ...(request.body === undefined
            ? {}
            : { body: JSON.stringify(request.body) }),
        redirect: 'error',
        signal: AbortSignal.timeout(TIMEOUT_MS),
    });

    const text = await response.text();
    return {
        ok: response.ok,
        status: response.status,
        data: withoutSecrets(parse(text)),
    };
}

function ownAddress(): string {
    return `http://127.0.0.1:${process.env.API_PORT || 3001}`;
}

function parse(text: string): unknown {
    try {
        return JSON.parse(text);
    } catch {
        return text;
    }
}
