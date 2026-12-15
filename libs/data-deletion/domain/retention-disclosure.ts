/**
 * What a deletion leaves behind, and for how long. Shown in the
 * confirmation modal and in the completion email; the windows must match
 * the infrastructure's real retention.
 */
export const RETENTION_DISCLOSURE: ReadonlyArray<{
    what: string;
    window: string;
}> = [
    { what: 'Database backups', window: 'up to 30 days' },
    { what: 'Operational logs', window: '30 days' },
    { what: 'Database audit logs', window: '365 days' },
    { what: 'Kody Runtime model-call receipts', window: 'up to 30 days' },
    {
        what: 'Invoices and payment records held by our payment processor',
        window: 'as long as tax law requires',
    },
    {
        what: 'Subscription and credit records in our billing service',
        window: 'deleted 3 days after billing closes',
    },
    {
        what: 'A deletion receipt (workspace id, timestamps and counts, no personal data)',
        window: '365 days',
    },
];
