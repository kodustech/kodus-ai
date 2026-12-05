export const EXTERNAL_ERASERS_TOKEN = Symbol.for('ExternalProcessorErasers');

export interface ExternalErasureResult {
    processor: string;
    /** `not_configured`: the credentials to delete are not set; the data is kept. */
    status: 'purged' | 'not_configured';
    count: number;
}

export interface ErasableUser {
    uuid: string;
    email: string;
}

/**
 * A processor outside our stores that holds organization or user data
 * (PostHog, Resend, Langfuse). Deleting what is not there succeeds; a
 * failure throws so the runner retries.
 */
export interface IExternalProcessorEraser {
    readonly processor: string;
    eraseOrganization(input: {
        organizationId: string;
        users: ErasableUser[];
    }): Promise<ExternalErasureResult>;
    eraseUser(user: ErasableUser): Promise<ExternalErasureResult>;
}
