import type {
    DefaultRiskCriterion,
    RiskCriterion,
} from "@services/risk-assessment/types";

/** A rule as the page lists it: a Kodus default with the team's changes, or a team rule. */
export type RiskRuleRow = DefaultRiskCriterion & {
    isDefault: boolean;
    /** A default whose name, instructions, files or authors the team changed. */
    edited: boolean;
};

/** Filters Kodus's rules ship without: set means changed. */
const FILTERS = [
    "includedFiles",
    "excludedFiles",
    "authors",
    "authorTeams",
    "excludedAuthors",
    "excludedAuthorTeams",
] as const;

const EDITABLE = ["name", "instructions", ...FILTERS] as const;

const stored = (rule: RiskCriterion): RiskCriterion => {
    const entry: RiskCriterion = {
        id: rule.id,
        ...(rule.name !== undefined && { name: rule.name }),
        enabled: rule.enabled,
        ...(rule.instructions !== undefined && {
            instructions: rule.instructions,
        }),
    };
    for (const key of FILTERS)
        if (rule[key] !== undefined) entry[key] = rule[key];
    return entry;
};

export function riskRuleRows(
    defaults: readonly DefaultRiskCriterion[],
    criteria: readonly RiskCriterion[],
    retiredIds: readonly string[] = [],
): RiskRuleRow[] {
    const byId = new Map(criteria.map((rule) => [rule.id, rule]));
    const defaultIds = new Set(defaults.map((rule) => rule.id));
    const retiredIdSet = new Set(retiredIds);
    return [
        ...defaults.map((base) => {
            const override = byId.get(base.id);
            // What the override changes, not what it holds: a copy of Kodus's
            // wording is not an edit.
            const changes = override && overrideOf(base, override);
            return {
                ...base,
                ...(override ? stored(override) : {}),
                isDefault: true,
                edited:
                    !!changes &&
                    EDITABLE.some((key) => changes[key] !== undefined),
            } as RiskRuleRow;
        }),
        // As the assessment resolves them: an override of a retired default
        // and a mistyped one (no name) are not applied, so not listed.
        ...criteria
            .filter(
                (rule) =>
                    !defaultIds.has(rule.id) &&
                    !retiredIdSet.has(rule.id) &&
                    rule.name &&
                    rule.instructions,
            )
            .map(
                (rule) =>
                    ({
                        ...rule,
                        isDefault: false,
                        edited: false,
                    }) as RiskRuleRow,
            ),
    ];
}

/**
 * The stored list with `rule` applied. A default keeps only what differs from
 * Kodus's version, so Kodus's later wording still reaches what the team did
 * not change; a default left as Kodus ships it is not stored at all.
 */
export function applyRiskRule(
    defaults: readonly DefaultRiskCriterion[],
    criteria: readonly RiskCriterion[],
    rule: RiskCriterion,
): RiskCriterion[] {
    const base = defaults.find((item) => item.id === rule.id);
    const entry = base ? overrideOf(base, rule) : stored(rule);
    if (!entry) return criteria.filter((item) => item.id !== rule.id);
    return criteria.some((item) => item.id === rule.id)
        ? criteria.map((item) => (item.id === rule.id ? entry : item))
        : [...criteria, entry];
}

/** A default back to Kodus's name, instructions, files and authors, on or off as it was. */
export const resetRiskRule = (
    defaults: readonly DefaultRiskCriterion[],
    criteria: readonly RiskCriterion[],
    id: string,
) =>
    applyRiskRule(defaults, criteria, {
        id,
        enabled: criteria.find((item) => item.id === id)?.enabled ?? true,
    });

function overrideOf(
    base: DefaultRiskCriterion,
    rule: RiskCriterion,
): RiskCriterion | undefined {
    const entry: RiskCriterion = { id: base.id, enabled: rule.enabled };
    if (rule.name && rule.name !== base.name) entry.name = rule.name;
    if (rule.instructions && rule.instructions !== base.instructions)
        entry.instructions = rule.instructions;
    for (const key of FILTERS) if (rule[key]?.length) entry[key] = rule[key];
    const changesSomething =
        !entry.enabled || EDITABLE.some((key) => entry[key] !== undefined);
    return changesSomething ? entry : undefined;
}

const AUTHOR_FILTERS = [
    ["Included authors", "authors", ""],
    ["Included teams", "authorTeams", "@"],
    ["Excluded authors", "excludedAuthors", ""],
    ["Excluded teams", "excludedAuthorTeams", "@"],
] as const;

export const hasAuthorFilters = (rule: RiskCriterion) =>
    AUTHOR_FILTERS.some(([, key]) => !!rule[key]?.length);

/** Label and value of each author filter a rule sets, for its row. */
export const authorFilterLines = (rule: RiskCriterion) =>
    AUTHOR_FILTERS.flatMap(([label, key, prefix]) =>
        rule[key]?.length
            ? [[label, rule[key].map((name) => prefix + name).join(", ")]]
            : [],
    );
