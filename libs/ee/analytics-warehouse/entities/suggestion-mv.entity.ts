import { Column, Entity, Index, PrimaryColumn } from 'typeorm';

import { ANALYTICS_SCHEMA } from '../schema.constant';

/**
 * Materialized view of `pullRequests.files[].suggestions[]` exploded one
 * row per suggestion. Populated by the ingestion worker on upsert of the
 * parent PR.
 */
@Entity({ schema: ANALYTICS_SCHEMA, name: 'suggestions_mv' })
@Index('idx_sugg_mv_org_created', ['organizationId', 'suggestionCreatedAt'])
@Index('idx_sugg_mv_pr', ['pullRequestId'])
@Index('idx_sugg_mv_org_custom_agent', ['organizationId', 'customAgentId'])
export class SuggestionMvEntity {
    @PrimaryColumn({ name: 'suggestion_id', type: 'text' })
    suggestionId: string;

    @Index()
    @Column({ name: 'organizationId', type: 'text' })
    organizationId: string;

    @Column({ name: 'pullRequestId', type: 'text' })
    pullRequestId: string;

    @Column({ name: 'repositoryId', type: 'text', nullable: true })
    repositoryId: string | null;

    @Column({ name: 'filePath', type: 'text', nullable: true })
    filePath: string | null;

    @Column({ name: 'label', type: 'text', nullable: true })
    label: string | null;

    @Column({ name: 'severity', type: 'text', nullable: true })
    severity: string | null;

    @Column({
        name: 'suggestionDeliveryStatus',
        type: 'text',
        nullable: true,
    })
    suggestionDeliveryStatus: string | null;

    @Column({
        name: 'suggestionImplementationStatus',
        type: 'text',
        nullable: true,
    })
    suggestionImplementationStatus: string | null;

    /**
     * Outcome of the last implementation check that looked at the suggestion:
     * `decided`, `unmeasured` (it could not decide), or null when none did.
     */
    @Column({
        name: 'suggestionImplementationCheckOutcome',
        type: 'text',
        nullable: true,
    })
    suggestionImplementationCheckOutcome: string | null;

    /**
     * `IMPLEMENTATION_CHECK_VERSION` of the check that last wrote the status;
     * null when the record carries none (version 1, or never checked).
     */
    @Column({
        name: 'suggestionImplementationCheckVersion',
        type: 'integer',
        nullable: true,
    })
    suggestionImplementationCheckVersion: number | null;

    /** The custom agent that made the finding; null for the main review. */
    @Column({ name: 'customAgentId', type: 'text', nullable: true })
    customAgentId: string | null;

    /** The agent's name when the finding was stored. */
    @Column({ name: 'customAgentName', type: 'text', nullable: true })
    customAgentName: string | null;

    @Column({
        name: 'suggestionCreatedAt',
        type: 'timestamptz',
        nullable: true,
    })
    suggestionCreatedAt: Date | null;

    /**
     * Kody Rule UUIDs this suggestion enforces — promoted from `raw` so
     * rule-level analytics can aggregate via GIN index.
     */
    @Column({
        name: 'brokenKodyRulesIds',
        type: 'text',
        array: true,
        nullable: true,
    })
    brokenKodyRulesIds: string[] | null;

    @Column({ name: 'raw', type: 'jsonb', nullable: true })
    raw: unknown;
}
