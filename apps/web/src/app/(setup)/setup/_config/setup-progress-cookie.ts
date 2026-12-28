// Shared by the client tracker that writes the cookie and the server page
// that reads it, so it must not live in a "use client" module.
export const SETUP_LAST_STEP_PREFIX = "setup-last-step";

export const getSetupCookieName = (userId: string) =>
    `${SETUP_LAST_STEP_PREFIX}-${userId}`;
