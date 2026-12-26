import type { FileChange } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import type { RiskCriterion } from '@libs/core/infrastructure/config/types/general/risk-assessment';
import { matchAuthor, type ResolveTeamMembership } from '../author-condition';
import { applicableRiskCriteria } from './assess-pr-risk';
import { effectiveRiskCriteria } from './default-risk-criteria';

/** Which risk rules the PR's author puts out of play. */
export interface RiskAuthorScope {
    /** Left out: the author is outside the rule's authors or teams, or excluded. */
    outOfScope: string[];
    /** Kept because the author, or a team they may be in, could not be read. */
    unverified: string[];
}

export const hasAuthorScope = (criterion: RiskCriterion) =>
    !!(
        criterion.authors?.length ||
        criterion.authorTeams?.length ||
        criterion.excludedAuthors?.length ||
        criterion.excludedAuthorTeams?.length
    );

/**
 * A rule applies to the PR when its author is listed (or no one is) and is
 * not excluded; an exclusion wins. When the answer depends on something that
 * could not be read, the rule applies: a rule the team asked for is never
 * dropped on a guess. Teams are only looked up for enabled rules that match a
 * changed file.
 */
export async function riskRulesOutOfAuthorScope(
    criteria: readonly RiskCriterion[] | undefined,
    files: FileChange[],
    author: string | undefined,
    membership: ResolveTeamMembership,
): Promise<RiskAuthorScope> {
    const scope: RiskAuthorScope = { outOfScope: [], unverified: [] };
    const scoped = effectiveRiskCriteria(criteria).filter(hasAuthorScope);
    for (const criterion of applicableRiskCriteria(scoped, files)) {
        const excluded =
            criterion.excludedAuthors?.length ||
            criterion.excludedAuthorTeams?.length
                ? await matchAuthor(
                      {
                          authors: criterion.excludedAuthors,
                          teams: criterion.excludedAuthorTeams,
                      },
                      author,
                      membership,
                  )
                : 'no-match';
        if (excluded === 'match') {
            scope.outOfScope.push(criterion.id);
            continue;
        }
        const included =
            criterion.authors?.length || criterion.authorTeams?.length
                ? await matchAuthor(
                      {
                          authors: criterion.authors,
                          teams: criterion.authorTeams,
                      },
                      author,
                      membership,
                  )
                : 'match';
        if (included === 'no-match') scope.outOfScope.push(criterion.id);
        else if (included === 'unknown' || excluded === 'unknown')
            scope.unverified.push(criterion.id);
    }
    return scope;
}
