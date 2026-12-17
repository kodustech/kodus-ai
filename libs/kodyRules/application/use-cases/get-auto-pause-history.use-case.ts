import { BadRequestException, Inject, Injectable } from '@nestjs/common';
import { Types } from 'mongoose';

import {
    IKodyRuleAutoPausesRepository,
    KODY_RULE_AUTO_PAUSES_REPOSITORY_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRuleAutoPauses.repository.contract';
import {
    IKodyRulesService,
    KODY_RULES_SERVICE_TOKEN,
} from '@libs/kodyRules/domain/contracts/kodyRules.service.contract';
import {
    KodyRuleAutoPauseState,
    KodyRulesStatus,
} from '@libs/kodyRules/domain/interfaces/kodyRules.interface';

const DEFAULT_PAGE_SIZE = 20;
const MAX_PAGE_SIZE = 100;

export interface AutoPauseHistoryItem {
    id: string;
    ruleId: string;
    /** The rule's current title, or the one it had when paused if it is gone. */
    ruleTitle: string;
    repositoryId: string;
    directoryId: string | null;
    state: KodyRuleAutoPauseState;
    pausedAt: Date;
    windowStart: Date;
    windowEnd: Date;
    triggers: number;
    implemented: number;
    rate: number;
    thumbsUp: number;
    thumbsDown: number;
    resumedAt: Date | null;
    /** Email of who resumed it. */
    resumedBy: string | null;
    /** False once the rule is deleted. */
    ruleExists: boolean;
    currentStatus: KodyRulesStatus | null;
}

export interface AutoPauseHistoryResult {
    items: AutoPauseHistoryItem[];
    nextCursor: string | null;
    total: number;
    firstPausedAt: Date | null;
}

/**
 * Every automatic pause in a scope, newest first, with what became of each
 * rule. The global scope lists the whole organization, narrowed to global
 * rules and the repositories the member reads.
 */
@Injectable()
export class GetAutoPauseHistoryUseCase {
    constructor(
        @Inject(KODY_RULE_AUTO_PAUSES_REPOSITORY_TOKEN)
        private readonly autoPauses: IKodyRuleAutoPausesRepository,
        @Inject(KODY_RULES_SERVICE_TOKEN)
        private readonly kodyRulesService: Pick<
            IKodyRulesService,
            'findRulesIndex'
        >,
    ) {}

    async execute(input: {
        organizationId: string;
        repositoryId?: string;
        directoryId?: string;
        cursor?: string;
        limit?: number;
        /** The repositories the member reads, or null when every one. */
        readableRepositories: string[] | null;
    }): Promise<AutoPauseHistoryResult> {
        const after = input.cursor ? decodeCursor(input.cursor) : undefined;
        const limit = Math.min(
            Math.max(Math.trunc(input.limit ?? DEFAULT_PAGE_SIZE), 1),
            MAX_PAGE_SIZE,
        );
        const repositoryPage =
            !!input.repositoryId && input.repositoryId !== 'global';

        const [history, ruleIndex] = await Promise.all([
            this.autoPauses.findHistory({
                organizationId: input.organizationId,
                repositoryIds: repositoryPage
                    ? [input.repositoryId!]
                    : input.readableRepositories === null
                      ? undefined
                      : ['global', ...input.readableRepositories],
                directoryId: repositoryPage ? input.directoryId : undefined,
                after,
                // One more than shown tells whether another page exists.
                limit: limit + 1,
            }),
            this.kodyRulesService.findRulesIndex(input.organizationId),
        ]);

        const rules = new Map(
            (ruleIndex ?? []).map((rule) => [rule.uuid, rule]),
        );
        const shown = history.records.slice(0, limit);
        const last = shown[shown.length - 1];

        return {
            items: shown.map((record) => {
                const rule = rules.get(record.ruleId);
                const ruleExists =
                    !!rule && rule.status !== KodyRulesStatus.DELETED;
                return {
                    id: record.id,
                    ruleId: record.ruleId,
                    ruleTitle:
                        ruleExists && rule?.title
                            ? rule.title
                            : record.ruleTitle,
                    repositoryId: record.repositoryId,
                    directoryId: record.directoryId ?? null,
                    state: record.state,
                    pausedAt: record.pausedAt,
                    windowStart: record.windowStart,
                    windowEnd: record.windowEnd,
                    triggers: record.triggers,
                    implemented: record.implemented,
                    rate: record.rate,
                    thumbsUp: record.thumbsUp,
                    thumbsDown: record.thumbsDown,
                    resumedAt: record.resumedAt ?? null,
                    resumedBy: record.resumedBy?.userEmail ?? null,
                    ruleExists,
                    currentStatus: rule?.status ?? null,
                };
            }),
            nextCursor:
                history.records.length > limit && last
                    ? encodeCursor(last.pausedAt, last.id)
                    : null,
            total: history.total,
            firstPausedAt: history.firstPausedAt,
        };
    }
}

function encodeCursor(pausedAt: Date, id: string): string {
    return Buffer.from(
        JSON.stringify({ p: new Date(pausedAt).toISOString(), i: id }),
    ).toString('base64url');
}

function decodeCursor(cursor: string): { pausedAt: Date; id: string } {
    try {
        const { p, i } = JSON.parse(
            Buffer.from(cursor, 'base64url').toString('utf8'),
        );
        const pausedAt = new Date(p);
        if (
            typeof i === 'string' &&
            Types.ObjectId.isValid(i) &&
            !Number.isNaN(pausedAt.getTime())
        ) {
            return { pausedAt, id: i };
        }
    } catch {
        // Falls through to the refusal below.
    }
    throw new BadRequestException('Invalid cursor');
}
