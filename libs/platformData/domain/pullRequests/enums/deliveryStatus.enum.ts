export enum DeliveryStatus {
    SENT = 'sent',
    NOT_SENT = 'not_sent',
    FAILED_LINES_MISMATCH = 'failed_lines_mismatch',
    FAILED = 'failed',
    REPLACED = 'replaced',
    /**
     * Delivered inside a single-comment agent's PR-level comment, with no
     * comment of its own. Stored only to be measured: every reader that
     * looks for `SENT` (links, counts, threads) leaves it out, as it did
     * before these findings were stored; the implementation check and the
     * warehouse count it as sent.
     */
    SENT_IN_SINGLE_COMMENT = 'sent_in_single_comment',
}

/** Reached the PR, on its own comment or inside a single comment: what the implementation rate measures. */
export function isDeliveredForMeasurement(status: unknown): boolean {
    return (
        status === DeliveryStatus.SENT ||
        status === DeliveryStatus.SENT_IN_SINGLE_COMMENT
    );
}
