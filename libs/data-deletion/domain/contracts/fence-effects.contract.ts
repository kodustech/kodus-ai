export const FENCE_EFFECTS_TOKEN = Symbol.for('OrganizationFenceEffects');

/**
 * What follows a committed fence outside Postgres: pausing the
 * organization's scheduled scans and telling people. Each must be safe to
 * repeat, because the runner re-runs them when it fences on the roll-forward
 * path.
 */
export interface IOrganizationFenceEffects {
    afterFence(input: {
        deletionId: string;
        organizationId: string;
        organizationName: string;
        requesterEmail: string;
        memberEmails: string[];
    }): Promise<void>;
}
