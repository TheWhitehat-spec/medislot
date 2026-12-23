const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** How long a patient stays signed in: without using the site, and at most. */
export const sessionLimits = (rememberDevice: boolean) => (rememberDevice ? { idleMs: 7 * DAY, absoluteMs: 30 * DAY } : { idleMs: 30 * MIN, absoluteMs: 12 * HOUR });

/** A new patient has this long to finish their first sign-in. */
export const SETUP_SESSION_MS = 10 * MIN;
/** Lifetime of the temporary password Medimo emails to a new patient. */
export const TEMP_PASSWORD_MS = 24 * HOUR;
export const EMAIL_LINK_MS = 24 * HOUR;
