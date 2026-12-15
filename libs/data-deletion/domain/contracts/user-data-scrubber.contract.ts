export const USER_DATA_SCRUBBER_TOKEN = Symbol.for('UserDataScrubber');

export interface ErasedUser {
    userId: string;
    email: string;
    organizationId: string;
}

/**
 * Removes or anonymizes what an erased user leaves outside the user's own
 * Postgres rows: Mongo records keyed by the user, the email inside records
 * the organization keeps, and the user's person in external processors.
 * Runs after the Postgres erasure commits; must be idempotent.
 */
export interface IUserDataScrubber {
    scrubUser(user: ErasedUser): Promise<void>;
}
