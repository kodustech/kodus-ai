// The login of a job, checked (a leaf: steps.mjs reads it, so it imports nothing of the runner).
import { JobError } from './job-error.mjs';

export const LOGIN_KEYS = ['path', 'emailSelector', 'passwordSelector', 'submitSelector', 'signedInSelector', 'email', 'password'];
/** The shortest credential the runner masks: shorter ones would also be masked inside ordinary words. */
export const LOGIN_VALUE_MIN = 8;
const LOGIN_VALUE_MAX = 512;
const SERVICE_PATH = /^\/([^/\\][^\\]*)?$/;
const SIDE_DETECTING = /(^|\/)(\.git|\.hg|\.svn|\.env[^/;]*|\.kodus|proc|sys)(\/|;|$)/i;
const INTERNAL_SELECTOR = /(^|>>\s*)internal:/;

/** The login of a job, checked; throws JobError. Absent stays undefined. */
export function checkLogin(login) {
    if (login === undefined) return undefined;
    if (!login || typeof login !== 'object' || Array.isArray(login)) throw new JobError('login is an object');
    if (Object.keys(login).sort().join(',') !== [...LOGIN_KEYS].sort().join(',')) throw new JobError('login takes exactly its fields');
    for (const k of LOGIN_KEYS) if (typeof login[k] !== 'string' || login[k].length < 1) throw new JobError(`login.${k} is a string`);
    if (login.path.length > 2_048 || !SERVICE_PATH.test(login.path)) throw new JobError('login.path is a path on the app');
    if (SIDE_DETECTING.test(login.path.split(/[?#]/)[0])) throw new JobError('login.path reads the code, not the behavior');
    for (const k of ['emailSelector', 'passwordSelector', 'submitSelector', 'signedInSelector']) {
        if (login[k].length > 1_024) throw new JobError(`login.${k} is too long`);
        if (INTERNAL_SELECTOR.test(login[k])) throw new JobError('internal selectors are not allowed');
    }
    for (const k of ['email', 'password']) {
        if (login[k].length < LOGIN_VALUE_MIN || login[k].length > LOGIN_VALUE_MAX) throw new JobError(`login.${k} is ${LOGIN_VALUE_MIN} to ${LOGIN_VALUE_MAX} characters`);
        if (/[\r\n]/.test(login[k])) throw new JobError(`login.${k} is one line`);
    }
    return { ...login };
}
