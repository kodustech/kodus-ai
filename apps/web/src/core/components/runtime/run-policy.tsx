"use client";

import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import { Label } from "@components/ui/label";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Switch } from "@components/ui/switch";
import type {
    RuntimeMode,
    RuntimeWhoCanAsk,
} from "@services/runtime/contracts";
import {
    RUNTIME_MODE_OPTIONS,
    WHO_CAN_ASK_OPTIONS,
} from "@services/runtime/labels";
import {
    conditionError,
    RULE_FIELDS,
    type DraftRule,
    type RuleField,
    type RuntimeDraft,
} from "@services/runtime/model/rules";
import { PlusIcon, XIcon } from "lucide-react";
import { cn } from "src/core/utils/components";

const SWITCHES = [
    {
        name: "runOnAgentPullRequests",
        label: "Also run on PRs opened by coding agents",
        hint: "Claude Code, Codex, Devin and other bot authors.",
    },
    {
        name: "runOnNewPushes",
        label: "Run again on new pushes",
        hint: "Off: runs once, when the PR opens or a rule first matches.",
    },
] as const;

const RulesEditor = ({
    rules,
    onChange,
    disabled,
}: {
    rules: DraftRule[];
    onChange: (rules: DraftRule[]) => void;
    disabled: boolean;
}) => {
    const setRule = (i: number, rule: DraftRule | null) =>
        onChange(
            rule === null
                ? rules.filter((_, j) => j !== i)
                : rules.map((r, j) => (j === i ? rule : r)),
        );
    return (
        <div className="flex flex-col gap-3">
            <div className="flex flex-col gap-0.5">
                <span className="text-text-primary text-sm font-medium">
                    Rules
                </span>
                <span className="text-text-secondary text-xs">
                    Checked first and free to evaluate. A PR that matches every
                    condition of any rule runs.
                </span>
            </div>
            {rules.length === 0 && (
                <p className="text-text-secondary text-sm">No rule yet.</p>
            )}
            <ol className="flex flex-col gap-2">
                {rules.map((rule, i) => (
                    <li
                        key={i}
                        aria-label={`Rule ${i + 1}`}
                        className="bg-card-lv2 grid gap-3 rounded-lg p-3 md:grid-cols-[minmax(0,1fr)_auto]">
                        <div className="flex flex-col gap-2">
                            <span className="text-text-tertiary text-xs">
                                When
                            </span>
                            {rule.conditions.map((c, k) => {
                                const error = conditionError(c);
                                const meta = RULE_FIELDS.find(
                                    (f) => f.field === c.field,
                                )!;
                                const setCondition = (
                                    patch: Partial<typeof c> | null,
                                ) =>
                                    setRule(i, {
                                        conditions:
                                            patch === null
                                                ? rule.conditions.filter(
                                                      (_, m) => m !== k,
                                                  )
                                                : rule.conditions.map((x, m) =>
                                                      m === k
                                                          ? { ...x, ...patch }
                                                          : x,
                                                  ),
                                    });
                                return (
                                    <div
                                        key={k}
                                        className="flex flex-wrap items-center gap-2">
                                        {k > 0 && (
                                            <span className="text-text-tertiary w-8 text-xs">
                                                and
                                            </span>
                                        )}
                                        <Select
                                            value={c.field}
                                            disabled={disabled}
                                            onValueChange={(field) =>
                                                setCondition({
                                                    field: field as RuleField,
                                                    value: "",
                                                })
                                            }>
                                            <SelectTrigger
                                                className="w-56"
                                                aria-label={`Rule ${i + 1}, condition ${k + 1}`}>
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                {RULE_FIELDS.map((f) => (
                                                    <SelectItem
                                                        key={f.field}
                                                        value={f.field}>
                                                        {f.label}
                                                    </SelectItem>
                                                ))}
                                            </SelectContent>
                                        </Select>
                                        <Input
                                            value={c.value}
                                            disabled={disabled}
                                            placeholder={meta.placeholder}
                                            inputMode={
                                                c.field === "files_changed"
                                                    ? "numeric"
                                                    : undefined
                                            }
                                            aria-label={`${meta.label}, rule ${i + 1}`}
                                            aria-invalid={
                                                !!error && c.value !== ""
                                            }
                                            onChange={(e) =>
                                                setCondition({
                                                    value: e.target.value,
                                                })
                                            }
                                            className={cn(
                                                "min-w-40 flex-1",
                                                c.field !== "files_changed" &&
                                                    "font-mono",
                                            )}
                                        />
                                        <Button
                                            size="icon-sm"
                                            variant="cancel"
                                            disabled={disabled}
                                            aria-label={`Remove condition ${k + 1} of rule ${i + 1}`}
                                            onClick={() =>
                                                rule.conditions.length === 1
                                                    ? setRule(i, null)
                                                    : setCondition(null)
                                            }>
                                            <XIcon />
                                        </Button>
                                    </div>
                                );
                            })}
                            <Button
                                size="xs"
                                variant="helper"
                                className="w-fit"
                                disabled={
                                    disabled || rule.conditions.length >= 5
                                }
                                leftIcon={<PlusIcon />}
                                onClick={() =>
                                    setRule(i, {
                                        conditions: [
                                            ...rule.conditions,
                                            {
                                                field: "changed_paths",
                                                value: "",
                                            },
                                        ],
                                    })
                                }>
                                Add condition
                            </Button>
                        </div>
                        <div className="flex flex-col gap-2 md:items-end">
                            <span className="text-text-tertiary text-xs">
                                Then
                            </span>
                            <span className="text-text-primary text-sm font-medium">
                                Run
                            </span>
                        </div>
                    </li>
                ))}
            </ol>
            <Button
                size="sm"
                variant="helper"
                className="w-fit"
                disabled={disabled || rules.length >= 20}
                leftIcon={<PlusIcon />}
                onClick={() =>
                    onChange([
                        ...rules,
                        { conditions: [{ field: "changed_paths", value: "" }] },
                    ])
                }>
                Add rule
            </Button>
        </div>
    );
};

/** The run policy owned by the primary repository of an environment. */
export const RunPolicy = ({
    draft,
    onChange,
    disabled,
}: {
    draft: RuntimeDraft;
    onChange: (draft: RuntimeDraft) => void;
    disabled: boolean;
}) => (
    <div className="divide-card-lv3 divide-y text-sm">
        <div className="grid items-start gap-3 py-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
            <Label htmlFor="runtime-mode" className="sm:pt-2.5">
                When it runs
            </Label>
            <div className="flex min-w-0 flex-col gap-2">
                <Select
                    value={draft.mode}
                    disabled={disabled}
                    onValueChange={(mode) =>
                        onChange({ ...draft, mode: mode as RuntimeMode })
                    }>
                    <SelectTrigger
                        id="runtime-mode"
                        className="w-full sm:max-w-80">
                        <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                        {RUNTIME_MODE_OPTIONS.filter(
                            ({ value }) => value !== "off",
                        ).map((option) => (
                            <SelectItem key={option.value} value={option.value}>
                                {option.label}
                            </SelectItem>
                        ))}
                    </SelectContent>
                </Select>
                <p className="text-text-secondary">
                    {
                        RUNTIME_MODE_OPTIONS.find(
                            ({ value }) => value === draft.mode,
                        )?.hint
                    }
                </p>
            </div>
        </div>

        <div className="grid items-start gap-3 py-4 sm:grid-cols-[12rem_minmax(0,1fr)]">
            <Label htmlFor="runtime-who-can-ask" className="sm:pt-2.5">
                Who may ask <code>@kody runtime</code>
            </Label>
            <Select
                value={draft.whoCanAsk}
                disabled={disabled || draft.mode === "off"}
                onValueChange={(whoCanAsk) =>
                    onChange({
                        ...draft,
                        whoCanAsk: whoCanAsk as RuntimeWhoCanAsk,
                    })
                }>
                <SelectTrigger
                    id="runtime-who-can-ask"
                    className="w-full sm:max-w-80">
                    <SelectValue />
                </SelectTrigger>
                <SelectContent>
                    {WHO_CAN_ASK_OPTIONS.map((option) => (
                        <SelectItem key={option.value} value={option.value}>
                            {option.label}
                        </SelectItem>
                    ))}
                </SelectContent>
            </Select>
        </div>

        {draft.mode === "rules" && (
            <div className="flex flex-col gap-4 py-4">
                <RulesEditor
                    rules={draft.rules}
                    disabled={disabled}
                    onChange={(rules) => onChange({ ...draft, rules })}
                />
                {SWITCHES.map((option) => (
                    <div key={option.name} className="flex items-start gap-3">
                        <Switch
                            id={`runtime-${option.name}`}
                            size="sm"
                            checked={draft[option.name]}
                            disabled={disabled}
                            onCheckedChange={(value) =>
                                onChange({ ...draft, [option.name]: value })
                            }
                        />
                        <div className="flex flex-col gap-0.5">
                            <Label htmlFor={`runtime-${option.name}`}>
                                {option.label}
                            </Label>
                            <span className="text-text-secondary text-xs">
                                {option.hint}
                            </span>
                        </div>
                    </div>
                ))}
            </div>
        )}
    </div>
);
