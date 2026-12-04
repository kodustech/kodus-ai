/**
 * Whether a terminus check came back `up`. Terminus 12 resolves a failed check
 * as `down` (with a `message`) instead of throwing, and may answer `degraded`;
 * none of these checks opts into `degraded`, so only `up` is healthy. Takes a
 * plain `string` status because, with `strictNullChecks` off, terminus 12's
 * result type keeps only its failure arm and types `status` as
 * `'down' | 'degraded'`, which makes an `'up'` comparison a type error.
 */
export const isUp = (check: { status: string }): boolean =>
    check.status === 'up';
