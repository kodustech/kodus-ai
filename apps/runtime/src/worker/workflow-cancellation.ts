/**
 * Workflow control errors reach DBOS untouched. A stale owner cannot finalize or
 * release the current owner's claims. Keep this name for existing callers.
 */
export { isCancellation } from '../shared/errors';
