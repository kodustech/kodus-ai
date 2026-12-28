"use client";

import Link from "next/link";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import { Label } from "@components/ui/label";
import { RadioGroup } from "@components/ui/radio-group";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import TagInput from "@components/ui/tag-input";
import { Textarea } from "@components/ui/textarea";
import { TruncateStart } from "@components/ui/truncate-start";
import {
    agentRunMode,
    CUSTOM_AGENT_LIMITS,
    nameCollisionHint,
    newPrCondition,
    PR_CONDITION_FIELDS,
    prConditionOperators,
    prConditionsError,
    setAgentKnowledge,
    TAG_COLORS,
    withPrConditionField,
    withRunMode,
    type CustomAgentRunMode,
} from "@services/custom-agents/drafts";
import type {
    CustomAgent,
    CustomAgentPrCondition,
    CustomAgentPrConditionField,
    CustomAgentPrConditionOperator,
    CustomAgentPresentation,
    CustomAgentResolveReport,
    CustomAgentSeverity,
    CustomAgentUnfollowedCitation,
    KnowledgeItem,
} from "@services/custom-agents/types";
import { getBYOK } from "@services/organizationParameters/fetch";
import { useQuery } from "@tanstack/react-query";
import { PlusIcon, Trash2Icon } from "lucide-react";
import { cn } from "src/core/utils/components";
import {
    routingModelLabels,
    routingModelsFromConfig,
} from "src/features/ee/byok/_components/routing/routing-state";
import type { BYOKConfig } from "src/features/ee/byok/_types";

import { Choice, Field, Section } from "./field";
import { AgentKnowledgeField } from "./knowledge-card";
import { AGENT_MODEL_FIELD_ID } from "./status-strip";
import { UnfollowedCitations } from "./unfollowed-citations";

/** Repositories skills and docs come from: linked first, then any in use. */
const knowledgeRepositories = (
    report: CustomAgentResolveReport | undefined,
    knowledge: KnowledgeItem[],
) => [
    ...new Map(
        [
            ...(report?.knowledge.status === "ok"
                ? (report.knowledge.linkedRepositories ?? [])
                : []),
            ...knowledge.flatMap((item) =>
                typeof item.repository === "string" && item.repository
                    ? [item.repository]
                    : [],
            ),
        ].map((name) => [name.toLowerCase(), name]),
    ).values(),
];

type Patch = (patch: (agent: CustomAgent) => CustomAgent) => void;

export const InstructionsCard = ({
    agent,
    canEdit,
    onChange,
    nameError,
}: {
    agent: CustomAgent;
    canEdit: boolean;
    onChange: Patch;
    /** Why the name can't be saved (another agent has its command name). */
    nameError?: string | null;
}) => (
    <Section
        title="Instructions"
        description="A brief to a reviewer who knows the codebase: what to look for, what to ignore, what proof a finding needs.">
        <Field
            label="Name"
            htmlFor="agent-name"
            hint={nameCollisionHint(agent.name) ?? undefined}
            error={nameError ?? undefined}>
            <Input
                id="agent-name"
                size="md"
                value={agent.name}
                aria-invalid={nameError ? true : undefined}
                aria-describedby={nameError ? "agent-name-error" : undefined}
                disabled={!canEdit}
                maxLength={60}
                onChange={(e) =>
                    onChange((current) => ({
                        ...current,
                        name: e.target.value,
                    }))
                }
            />
        </Field>
        <Field
            label="Instructions"
            htmlFor="agent-instructions"
            hint={`${agent.instructions.length} / ${CUSTOM_AGENT_LIMITS.maxInstructionsLength}`}>
            <Textarea
                id="agent-instructions"
                className="min-h-40 font-mono text-xs"
                value={agent.instructions}
                disabled={!canEdit}
                maxLength={CUSTOM_AGENT_LIMITS.maxInstructionsLength}
                onChange={(e) =>
                    onChange((current) => ({
                        ...current,
                        instructions: e.target.value,
                    }))
                }
            />
        </Field>
        <RunModeField agent={agent} canEdit={canEdit} onChange={onChange} />
    </Section>
);

const RUN_MODES: Array<{
    value: CustomAgentRunMode;
    label: string;
    description: string;
}> = [
    {
        value: "every",
        label: "Every pull request",
        description: "Runs whenever a pull request changes its files.",
    },
    {
        value: "conditions",
        label: "Pull requests that meet conditions",
        description:
            "Runs only when the title, description, branch or labels match.",
    },
    {
        value: "risk",
        label: "When risk is found",
        description:
            "Runs only after Risk assessment confirms a risk on the pull request.",
    },
];

/**
 * When the agent runs on its own (#2974): every pull request, the ones that
 * meet its conditions, or the ones with confirmed risk. `@kody -v` ignores
 * the choice.
 */
const RunModeField = ({
    agent,
    canEdit,
    onChange,
}: {
    agent: CustomAgent;
    canEdit: boolean;
    onChange: Patch;
}) => {
    const mode = agentRunMode(agent);
    return (
        <div className="flex flex-col gap-1.5">
            <span
                id="agent-run-mode-label"
                className="text-text-primary text-xs font-medium">
                Run automatically
            </span>
            <RadioGroup.Root
                aria-labelledby="agent-run-mode-label"
                value={mode}
                disabled={!canEdit}
                onValueChange={(value) =>
                    onChange((current) =>
                        withRunMode(current, value as CustomAgentRunMode),
                    )
                }
                className="gap-2">
                {RUN_MODES.map((option) => (
                    <div
                        key={option.value}
                        className={cn(
                            "bg-card-lv2 flex min-w-0 flex-col rounded-xl border border-transparent",
                            mode === option.value && "border-card-lv3",
                        )}>
                        <Label className="flex cursor-pointer items-start gap-3 px-4 py-3">
                            <RadioGroup.Item
                                value={option.value}
                                className="mt-0.5"
                            />
                            <span className="flex flex-col">
                                <span className="text-text-primary text-sm font-medium">
                                    {option.label}
                                </span>
                                <span className="text-text-secondary text-xs">
                                    {option.description}
                                </span>
                            </span>
                        </Label>
                        {option.value === "conditions" &&
                            mode === "conditions" && (
                                <PrConditionsBuilder
                                    agent={agent}
                                    canEdit={canEdit}
                                    onChange={onChange}
                                />
                            )}
                    </div>
                ))}
            </RadioGroup.Root>
            <span className="text-text-tertiary text-xs">
                <span className="font-mono">@kody -v</span> runs the agent on
                demand, whatever is chosen here.
            </span>
        </div>
    );
};

const VALUE_PLACEHOLDER: Record<CustomAgentPrConditionField, string> = {
    "title-or-description": "PROJ-, then Enter",
    "title": "PROJ-, then Enter",
    "description": "PROJ-, then Enter",
    "branch": "fix/, then Enter",
    "label": "bug, then Enter",
};

/**
 * The conditions, one per row, read as a sentence: field, operator, values.
 * Every row must match; a row matches when any of its values does.
 */
const PrConditionsBuilder = ({
    agent,
    canEdit,
    onChange,
}: {
    agent: CustomAgent;
    canEdit: boolean;
    onChange: Patch;
}) => {
    const conditions = agent.prConditions ?? [];
    const error = prConditionsError(agent);
    const setConditions = (
        next: (current: CustomAgentPrCondition[]) => CustomAgentPrCondition[],
    ) =>
        onChange((current) => ({
            ...current,
            prConditions: next(current.prConditions ?? []),
        }));
    const setAt = (
        index: number,
        patch: (condition: CustomAgentPrCondition) => CustomAgentPrCondition,
    ) =>
        setConditions((current) =>
            current.map((condition, position) =>
                position === index ? patch(condition) : condition,
            ),
        );
    const atLimit = conditions.length >= CUSTOM_AGENT_LIMITS.maxPrConditions;

    return (
        <div className="border-card-lv3 mx-4 mb-4 flex min-w-0 flex-col gap-2 border-t pt-3">
            {conditions.map((condition, index) => (
                <div key={index} className="flex flex-col gap-2">
                    {index > 0 && (
                        <span className="text-text-tertiary text-[11px] font-semibold tracking-wide uppercase">
                            and
                        </span>
                    )}
                    <div
                        className="bg-card-lv1 flex min-w-0 flex-col gap-2 rounded-lg p-3"
                        data-testid="agent-pr-condition">
                        <div className="flex min-w-0 items-center gap-2">
                            <Select
                                value={condition.field}
                                disabled={!canEdit}
                                onValueChange={(field) =>
                                    setAt(index, (current) =>
                                        withPrConditionField(
                                            current,
                                            field as CustomAgentPrConditionField,
                                        ),
                                    )
                                }>
                                <SelectTrigger
                                    size="md"
                                    className="min-w-0 flex-1"
                                    aria-label={`Condition ${index + 1} field`}>
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {PR_CONDITION_FIELDS.map((field) => (
                                        <SelectItem
                                            key={field.value}
                                            value={field.value}>
                                            {field.label}
                                        </SelectItem>
                                    ))}
                                </SelectContent>
                            </Select>
                            <Select
                                value={condition.operator}
                                disabled={
                                    !canEdit || condition.field === "label"
                                }
                                onValueChange={(operator) =>
                                    setAt(index, (current) => ({
                                        ...current,
                                        operator:
                                            operator as CustomAgentPrConditionOperator,
                                    }))
                                }>
                                <SelectTrigger
                                    size="md"
                                    className="w-36 shrink-0"
                                    aria-label={`Condition ${index + 1} operator`}>
                                    <SelectValue />
                                </SelectTrigger>
                                <SelectContent>
                                    {prConditionOperators(condition.field).map(
                                        (operator) => (
                                            <SelectItem
                                                key={operator.value}
                                                value={operator.value}>
                                                {operator.label}
                                            </SelectItem>
                                        ),
                                    )}
                                </SelectContent>
                            </Select>
                            {conditions.length > 1 && (
                                <Button
                                    size="icon-md"
                                    variant="cancel"
                                    aria-label={`Remove condition ${index + 1}`}
                                    disabled={!canEdit}
                                    onClick={() =>
                                        setConditions((current) =>
                                            current.filter(
                                                (_, position) =>
                                                    position !== index,
                                            ),
                                        )
                                    }>
                                    <Trash2Icon />
                                </Button>
                            )}
                        </div>
                        <div className="min-w-0">
                            <TagInput
                                id={`agent-pr-condition-${index}`}
                                tags={condition.values}
                                disabled={!canEdit}
                                caseInsensitive
                                commitOnBlur
                                maxTags={
                                    CUSTOM_AGENT_LIMITS.maxPrConditionValues
                                }
                                maxLength={
                                    CUSTOM_AGENT_LIMITS.maxPrConditionValueLength
                                }
                                placeholder={VALUE_PLACEHOLDER[condition.field]}
                                onTagsChange={(values) =>
                                    setAt(index, (current) => ({
                                        ...current,
                                        values,
                                    }))
                                }
                            />
                        </div>
                    </div>
                </div>
            ))}
            <div className="flex flex-wrap items-center justify-between gap-2">
                <Button
                    size="xs"
                    variant="helper"
                    leftIcon={<PlusIcon />}
                    disabled={!canEdit || atLimit}
                    onClick={() =>
                        setConditions((current) => [
                            ...current,
                            newPrCondition(),
                        ])
                    }>
                    Add condition
                </Button>
            </div>
            {error ? (
                <span role="alert" className="text-danger text-xs">
                    {error}
                </span>
            ) : (
                <span className="text-text-tertiary text-xs">
                    All conditions must match; a value matches where a word
                    starts, ignoring case. Description reads what the author
                    wrote; once the PR summary replaces it, only ticket lines
                    are left. Bitbucket has no labels.
                </span>
            )}
        </div>
    );
};

/** Globs holding `(` or `[`, which are glob syntax as well as path text. */
const globsWithBrackets = (agent: CustomAgent) =>
    [...(agent.scope.include ?? []), ...(agent.scope.exclude ?? [])].filter(
        (glob) => /[([]/.test(glob),
    );

export const FilesAndKnowledge = ({
    agent,
    knowledge,
    report,
    reportFailed,
    reportFailedReason,
    readKnowledge,
    canEdit,
    canEditFiles = canEdit,
    onChange,
    onKnowledgeChange,
    skillsHref,
    teamId,
    repositoryId,
    unfollowedCitations,
}: {
    agent: CustomAgent;
    knowledge: KnowledgeItem[];
    report?: CustomAgentResolveReport;
    /** The page's check failed. */
    reportFailed?: boolean;
    /** Why, when it is known (e.g. a firewall refused the check). */
    reportFailedReason?: string;
    /** What a review here reads, inherited levels merged in. */
    readKnowledge?: KnowledgeItem[];
    canEdit: boolean;
    /** False for an inherited agent, whose links are still this level's. */
    canEditFiles?: boolean;
    onChange: Patch;
    onKnowledgeChange: (next: KnowledgeItem[]) => void;
    skillsHref: string;
    /** To list skills and docs of another repository. */
    teamId?: string;
    repositoryId?: string;
    /** Files the agent's dropped findings cited without following them. */
    unfollowedCitations?: CustomAgentUnfollowedCitation[];
}) => {
    const bracketed = globsWithBrackets(agent);
    return (
        <Section
            title="Files & knowledge"
            description="The agent runs when a pull request changes a matching file, and reads the skills and docs it follows.">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Field
                    label="Files"
                    htmlFor="agent-include"
                    hint="e.g. src/payments/**. Empty runs on every pull request.">
                    <TagInput
                        id="agent-include"
                        tags={agent.scope.include ?? []}
                        disabled={!canEditFiles}
                        placeholder="Add a glob and press Enter"
                        onTagsChange={(include) =>
                            onChange((current) => ({
                                ...current,
                                scope: { ...current.scope, include },
                            }))
                        }
                    />
                </Field>
                <Field
                    label="Except"
                    htmlFor="agent-exclude"
                    hint="e.g. **/*.test.ts, **/generated/**">
                    <TagInput
                        id="agent-exclude"
                        tags={agent.scope.exclude ?? []}
                        disabled={!canEditFiles}
                        placeholder="Add a glob and press Enter"
                        onTagsChange={(exclude) =>
                            onChange((current) => ({
                                ...current,
                                scope: { ...current.scope, exclude },
                            }))
                        }
                    />
                </Field>
            </div>
            {bracketed.length > 0 && (
                <p role="note" className="text-text-secondary text-xs">
                    {bracketed.join(", ")}: parentheses and brackets are glob
                    syntax, so these also match as literal path text, as in
                    Next.js route folders like (shop) or [id].
                </p>
            )}
            <div className="flex flex-col gap-1.5">
                <span className="text-text-primary text-xs font-medium">
                    Skills &amp; docs
                </span>
                <span className="text-text-tertiary text-xs">
                    A skill opens when the change needs it, a doc loads whole.
                    From this repository they are read on the pull
                    request&apos;s target branch; from another repository, on
                    its default branch or the branch or tag you set.{" "}
                    <Link
                        href={skillsHref}
                        className="text-primary-light hover:underline">
                        Manage skills &amp; docs
                    </Link>
                </span>
                <AgentKnowledgeField
                    agentId={agent.id}
                    knowledge={knowledge}
                    report={report}
                    reportFailed={reportFailed}
                    reportFailedReason={reportFailedReason}
                    readKnowledge={readKnowledge}
                    canEdit={canEdit}
                    onChange={onKnowledgeChange}
                    teamId={teamId}
                    repositoryId={repositoryId}
                    instructions={agent.instructions}
                />
                {unfollowedCitations && unfollowedCitations.length > 0 && (
                    <UnfollowedCitations
                        agentId={agent.id}
                        citations={unfollowedCitations}
                        knowledge={knowledge}
                        repositories={knowledgeRepositories(report, knowledge)}
                        canEdit={canEdit}
                        teamId={teamId}
                        repositoryId={repositoryId}
                        onFollow={(item) =>
                            onKnowledgeChange(
                                setAgentKnowledge(
                                    knowledge,
                                    item,
                                    agent.id,
                                    true,
                                ),
                            )
                        }
                    />
                )}
            </div>
        </Section>
    );
};

const SEVERITIES: Array<{ value: CustomAgentSeverity | "any"; label: string }> =
    [
        // Unset follows the team's "Minimum severity to post", as the
        // review applies it; "Low" is the way to post everything.
        { value: "any", label: "Team minimum" },
        { value: "low", label: "Low (everything)" },
        { value: "medium", label: "Medium" },
        { value: "high", label: "High" },
        { value: "critical", label: "Critical" },
    ];

/** The tag colors an agent's comments can carry. */
export const TagColorPicker = ({
    value,
    disabled,
    onChange,
}: {
    value: string;
    disabled?: boolean;
    onChange: (color: string) => void;
}) => (
    <div className="flex gap-1.5">
        {TAG_COLORS.map((color) => (
            <button
                key={color}
                type="button"
                aria-label={`Tag color ${color}`}
                aria-pressed={value === color}
                disabled={disabled}
                onClick={() => onChange(color)}
                className={cn(
                    "size-5 rounded-full ring-offset-2 transition",
                    value === color && "ring-text-primary ring-2",
                )}
                style={{ backgroundColor: color }}
            />
        ))}
    </div>
);

export const CommentsAndModel = ({
    agent,
    canEdit,
    onChange,
}: {
    agent: CustomAgent;
    canEdit: boolean;
    onChange: Patch;
}) => {
    const set = (patch: Partial<CustomAgentPresentation>) =>
        onChange((current) => ({
            ...current,
            presentation: { ...current.presentation, ...patch },
        }));
    const presentation = agent.presentation;

    return (
        <Section
            title="Comments & model"
            description="Comments carry the agent's tag, so the team knows who is speaking.">
            <Field label="Tag">
                <div className="flex items-center gap-3">
                    <span
                        className="inline-flex h-6 items-center rounded px-2 text-xs font-medium text-white"
                        style={{ backgroundColor: presentation.tag.color }}>
                        {agent.name || "Agent"}
                    </span>
                    <TagColorPicker
                        value={presentation.tag.color}
                        disabled={!canEdit}
                        onChange={(color) => set({ tag: { color } })}
                    />
                </div>
            </Field>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Field
                    label="Format"
                    hint={
                        presentation.format === "inline"
                            ? "A comment on each line the agent flags."
                            : "All the agent's findings in one comment on the pull request."
                    }>
                    <Choice
                        value={presentation.format}
                        disabled={!canEdit}
                        onChange={(format) => set({ format })}
                        options={[
                            { value: "inline", label: "Inline comments" },
                            {
                                value: "single-comment",
                                label: "One PR comment",
                            },
                        ]}
                    />
                </Field>
                <Field
                    label="Minimum severity"
                    hint="Findings below it are not posted. Team minimum follows What to review.">
                    <Select
                        value={presentation.minSeverity ?? "any"}
                        disabled={!canEdit}
                        onValueChange={(value) =>
                            set({
                                minSeverity:
                                    value === "any"
                                        ? undefined
                                        : (value as CustomAgentSeverity),
                            })
                        }>
                        <SelectTrigger size="md">
                            <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                            {SEVERITIES.map((severity) => (
                                <SelectItem
                                    key={severity.value}
                                    value={severity.value}>
                                    {severity.label}
                                </SelectItem>
                            ))}
                        </SelectContent>
                    </Select>
                </Field>
                <Field
                    label="Max comments per pull request"
                    htmlFor="agent-max-comments"
                    hint="Posts the most severe ones. Empty for no limit.">
                    <Input
                        id="agent-max-comments"
                        size="md"
                        type="number"
                        min={1}
                        disabled={!canEdit}
                        value={presentation.maxComments ?? ""}
                        onChange={(e) => {
                            const value = Number.parseInt(e.target.value, 10);
                            set({
                                maxComments:
                                    Number.isFinite(value) && value > 0
                                        ? value
                                        : undefined,
                            });
                        }}
                    />
                </Field>
                <Field
                    label="Suggested fix"
                    hint="Code the comment proposes, when the agent is sure of the change. Never: it only describes the problem.">
                    <Choice
                        value={presentation.suggestedFix}
                        disabled={!canEdit}
                        onChange={(suggestedFix) => set({ suggestedFix })}
                        options={[
                            {
                                value: "when-confident",
                                label: "When confident",
                            },
                            { value: "never", label: "Never" },
                        ]}
                    />
                </Field>
            </div>

            <Field
                label="How it writes"
                htmlFor="agent-writing"
                hint="Tone, length and what every comment must say. Comments are in the language set in General. Empty: the team's writing settings.">
                <Textarea
                    id="agent-writing"
                    className="min-h-20 text-sm"
                    value={presentation.writing ?? ""}
                    disabled={!canEdit}
                    maxLength={CUSTOM_AGENT_LIMITS.maxWritingLength}
                    onChange={(e) =>
                        set({ writing: e.target.value || undefined })
                    }
                />
            </Field>
            <ModelsFields agent={agent} canEdit={canEdit} onChange={onChange} />
        </Section>
    );
};

const ROUTING_DEFAULT = "__routing";

/** The organization's BYOK models, shared by every model picker and label. */
export const useByokModels = () => {
    const byok = useQuery({
        queryKey: ["custom-agents-byok-models"],
        queryFn: async () => ((await getBYOK()) ?? null) as BYOKConfig | null,
        staleTime: 5 * 60 * 1000,
        retry: false,
    });
    // Named as Routing names them: a pin and its alias by id, one id on two
    // connections by connection.
    const routable = routingModelsFromConfig(byok.data);
    const labels = routingModelLabels(routable);
    const managed = new Set(
        routable.filter((m) => m.managed).map((m) => m.modelId),
    );
    return {
        models: byok.data?.models ?? [],
        routing: byok.data?.routing,
        isLoading: byok.isLoading,
        /** The Kodus default: Routing does not offer it as a pick. */
        isManaged: (id: string) => managed.has(id),
        /** A model's readable name, never its raw id. */
        nameOf: (id?: string) => (id ? labels.get(id) : undefined),
    };
};

/** The model picker, without a card around it. */
export const ModelsFields = ({
    agent,
    canEdit,
    onChange,
}: {
    agent: CustomAgent;
    canEdit: boolean;
    onChange: Patch;
}) => {
    const byok = useByokModels();
    const { routing, nameOf: labelOf } = byok;
    // An agent already on the Kodus default keeps it selectable.
    const models = byok.models.filter(
        (model) => !byok.isManaged(model.id) || model.id === agent.models?.run,
    );
    const routed = labelOf(
        routing?.taskOverrides?.customAgent ?? routing?.defaultModelId,
    );

    const pick = (value: string) =>
        onChange((current) => ({
            ...current,
            models: value === ROUTING_DEFAULT ? undefined : { run: value },
        }));

    // Radix's SelectValue and ItemText drop className: their span and the
    // icon are reached from the button, so a long label truncates.
    const shrinkLabel = "[&>div>span]:min-w-0 [&>div>svg]:shrink-0";
    const selector = (
        <Select
            value={agent.models?.run ?? ROUTING_DEFAULT}
            disabled={!canEdit || !models.length}
            onValueChange={pick}>
            <SelectTrigger
                size="md"
                aria-label="Model"
                id={AGENT_MODEL_FIELD_ID}
                className={shrinkLabel}>
                <SelectValue />
            </SelectTrigger>
            <SelectContent className="max-w-(--radix-select-content-available-width)">
                <SelectItem value={ROUTING_DEFAULT} className={shrinkLabel}>
                    <span className="flex min-w-0">
                        <span className="shrink-0 whitespace-pre">
                            {routed ? "Routing default · " : "Routing default"}
                        </span>
                        {routed && (
                            <TruncateStart title={routed}>
                                {routed}
                            </TruncateStart>
                        )}
                    </span>
                </SelectItem>
                {models.map((model) => (
                    <SelectItem
                        key={model.id}
                        value={model.id}
                        className={shrinkLabel}>
                        <span className="flex min-w-0">
                            <TruncateStart title={labelOf(model.id)}>
                                {labelOf(model.id)}
                            </TruncateStart>
                        </span>
                    </SelectItem>
                ))}
            </SelectContent>
        </Select>
    );

    return (
        <>
            {!byok.isLoading && !models.length && (
                <p className="text-text-secondary text-xs">
                    No BYOK models configured: the agent uses Kodus&apos;s
                    models.
                </p>
            )}
            <Field
                label="Model"
                hint="Reviews the change and verifies its findings. The default follows the routing table.">
                {selector}
            </Field>
        </>
    );
};
