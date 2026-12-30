"use client";

import { useMemo, useState, type ReactNode } from "react";
import { Alert, AlertDescription } from "@components/ui/alert";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@components/ui/dropdown-menu";
import { Input } from "@components/ui/input";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import {
    Sheet,
    SheetContent,
    SheetDescription,
    SheetHeader,
    SheetTitle,
} from "@components/ui/sheet";
import { Switch } from "@components/ui/switch";
import {
    CLOUD_TARGET_NAME,
    isCloudTarget,
} from "@libs/security-scan/domain/cloud-target";
import { nextRunAt } from "@libs/security-scan/domain/scan-schedule";
import { useGetSelectedRepositories } from "@services/codeManagement/hooks";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    removeSecurityScanSchedule,
    saveSecurityScanSchedule,
    securityScanSchedulesPath,
    setSecurityScanScheduleEnabled,
} from "@services/security-scans/fetch";
import { useSecurityScanSchedules } from "@services/security-scans/hooks";
import { useDependenciesChoice } from "@services/security-scans/package-check";
import {
    analysisLabel,
    type ScanCadence,
    type SecurityScanMode,
    type SecurityScanSchedule,
} from "@services/security-scans/types";
import { useQueryClient } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { MoreHorizontalIcon, PlusIcon, XCircleIcon } from "lucide-react";
import { useAuth } from "src/core/providers/auth.provider";
import { usePermissions } from "src/core/providers/permissions.provider";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { cn } from "src/core/utils/components";
import { extractRejectionMessage } from "src/core/utils/extract-error-message";
import { hasPermission } from "src/core/utils/permission-map";

import {
    isNoKnownPriceMessage,
    parseScanLimit,
} from "../../issues/_components/security-scan/format";
import { PanelClose } from "../../issues/_components/security-scan/panel";
import { NEW_SCAN, useAnalysisSelection } from "./application-context";
import {
    BusinessPolicies,
    policyError,
    policyLines,
} from "./custom-instructions";
import { IncludeLinkedRepositories } from "./include-linked-repositories";
import { useScanTarget, WhatToCheck, WhichAccount } from "./scan-choices";
import { ScanPriceNote } from "./scan-price-note";
import { useScanModels } from "./use-scan-models";

const ROUTING_MODEL = "__routing";

const CADENCE: Record<ScanCadence, string> = { daily: "day", weekly: "week" };
const MODE: Record<SecurityScanMode, string> = {
    incremental: "what changed",
    full: "the whole repository",
};
const UTC_WHEN = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
    timeZone: "UTC",
});
const whenUtc = (date: Date) => `${UTC_WHEN.format(date)} UTC`;

/** A label from one of the maps above, by its own key only. */
const labelOf = <K extends string>(
    labels: Record<K, string>,
    key: string,
): string | undefined =>
    Object.hasOwn(labels, key) ? labels[key as K] : undefined;

/**
 * "Schedules": a repository's deep scan on a clock. Each schedule reads as
 * one sentence, with a switch to pause it; a new one is written the same
 * way, and says when it first runs and where each run stops before saving.
 */
export const SchedulesButton = () => {
    const canSchedule = usePermission(Action.Create, ResourceType.SecurityScan);
    const [open, setOpen] = useState(false);
    if (!canSchedule) return null;
    return (
        <>
            <Button size="sm" variant="helper" onClick={() => setOpen(true)}>
                Manage
            </Button>
            <Sheet open={open} onOpenChange={setOpen}>
                <SheetContent className="w-full gap-0 py-0 md:max-w-2xl">
                    {open && <SchedulesPanel />}
                </SheetContent>
            </Sheet>
        </>
    );
};

type Composing = { repositoryId?: string; schedule?: SecurityScanSchedule };

const SchedulesPanel = () => {
    const { teamId } = useSelectedTeamId();
    const { organizationId } = useAuth();
    const permissions = usePermissions();
    const queryClient = useQueryClient();
    const schedules = useSecurityScanSchedules();
    const scanModels = useScanModels();
    const { data: allRepositories } = useGetSelectedRepositories(teamId);

    const repositories = useMemo(
        () =>
            !organizationId || !Array.isArray(allRepositories)
                ? []
                : allRepositories.filter((repo) =>
                      hasPermission({
                          permissions,
                          organizationId,
                          action: Action.Create,
                          resource: ResourceType.SecurityScan,
                          repoId: String(repo.id),
                      }),
                  ),
        [allRepositories, organizationId, permissions],
    );
    const nameOf = (s: SecurityScanSchedule) =>
        isCloudTarget(s.repository)
            ? CLOUD_TARGET_NAME
            : (repositories.find((r) => String(r.id) === s.repository.id)
                  ?.name ?? s.repository.id);

    const [composing, setComposing] = useState<Composing | null>(null);
    const [busy, setBusy] = useState<ReadonlySet<string>>(new Set());
    // Each row stays locked until its own request ends.
    const lock = (uuid: string, on: boolean) =>
        setBusy((current) => {
            const next = new Set(current);
            if (on) next.add(uuid);
            else next.delete(uuid);
            return next;
        });
    const [error, setError] = useState<string>();

    const refresh = () =>
        queryClient.invalidateQueries({
            queryKey: [securityScanSchedulesPath()],
        });

    const toggle = async (s: SecurityScanSchedule, enabled: boolean) => {
        lock(s.uuid, true);
        setError(undefined);
        try {
            await setSecurityScanScheduleEnabled(
                s.teamId,
                s.repository.id,
                enabled,
            );
            await refresh();
        } catch (e) {
            setError(
                extractRejectionMessage(e) ??
                    "We couldn't update the schedule. Try again.",
            );
        } finally {
            lock(s.uuid, false);
        }
    };

    const remove = async (s: SecurityScanSchedule) => {
        lock(s.uuid, true);
        setError(undefined);
        try {
            await removeSecurityScanSchedule(s.teamId, s.repository.id);
            await refresh();
        } catch (e) {
            setError(
                extractRejectionMessage(e) ??
                    "We couldn't remove the schedule. Try again.",
            );
        } finally {
            lock(s.uuid, false);
        }
    };

    const empty = !schedules.isLoading && schedules.data.length === 0;
    const showComposer = composing !== null || empty;

    return (
        <>
            <SheetHeader className="border-card-lv3/60 flex-row items-start gap-2 border-b py-4 pr-3 pl-6">
                <div className="min-w-0 flex-1 space-y-1.5">
                    <SheetTitle>Scheduled scans</SheetTitle>
                    <SheetDescription>
                        One schedule per repository, and one for your cloud
                        accounts. All run at 03:00 UTC.
                    </SheetDescription>
                </div>
                {!showComposer && (
                    <Button
                        size="sm"
                        variant="primary"
                        leftIcon={<PlusIcon />}
                        className="mt-1 shrink-0"
                        onClick={() => {
                            setError(undefined);
                            setComposing({});
                        }}>
                        New schedule
                    </Button>
                )}
                <PanelClose />
            </SheetHeader>

            <div className="min-h-0 flex-1 overflow-y-auto">
                {showComposer && (
                    <div className="border-card-lv3/60 border-b px-6 py-5">
                        <Composer
                            key={composing?.schedule?.uuid ?? "new"}
                            teamId={teamId}
                            repositories={repositories}
                            schedule={composing?.schedule}
                            models={scanModels.models}
                            routingLabel={scanModels.routingLabel}
                            canCancel={!empty}
                            onCancel={() => setComposing(null)}
                            onSaved={async () => {
                                await refresh();
                                setComposing(null);
                            }}
                        />
                    </div>
                )}

                {error && (
                    <Alert variant="danger" className="mx-6 mt-4">
                        <XCircleIcon />
                        <AlertDescription>{error}</AlertDescription>
                    </Alert>
                )}

                {schedules.data.length > 0 && (
                    <ul className="divide-card-lv3/60 divide-y">
                        {schedules.data.map((s) => (
                            <ScheduleRow
                                key={s.uuid}
                                schedule={s}
                                name={nameOf(s)}
                                model={
                                    s.modelId
                                        ? (scanModels.nameOf(s.modelId) ??
                                          "a picked model")
                                        : undefined
                                }
                                busy={busy.has(s.uuid)}
                                editing={composing?.schedule?.uuid === s.uuid}
                                onToggle={(on) => toggle(s, on)}
                                onEdit={() => {
                                    setError(undefined);
                                    setComposing({ schedule: s });
                                }}
                                onRemove={() => remove(s)}
                            />
                        ))}
                    </ul>
                )}
            </div>
        </>
    );
};

const ScheduleRow = ({
    schedule: s,
    name,
    model,
    busy,
    editing,
    onToggle,
    onEdit,
    onRemove,
}: {
    schedule: SecurityScanSchedule;
    name: string;
    model?: string;
    busy: boolean;
    editing: boolean;
    onToggle: (enabled: boolean) => void;
    onEdit: () => void;
    onRemove: () => void;
}) => {
    const next = new Date(s.nextRunAt);
    const limit =
        s.budget.maxUsd !== undefined
            ? `up to $${s.budget.maxUsd}`
            : s.budget.maxTokens !== undefined
              ? `up to ${s.budget.maxTokens.toLocaleString()} tokens`
              : "no limit";

    return (
        <li
            className={cn(
                "flex items-start gap-4 px-6 py-4",
                editing && "bg-card-lv2/50",
                !s.enabled && "opacity-70",
            )}>
            <div className="min-w-0 flex-1 space-y-1">
                <div className="flex items-center gap-2">
                    <span className="text-text-primary truncate text-sm font-semibold">
                        {name}
                    </span>
                    {!s.enabled && (
                        <Badge variant="helper" className="shrink-0">
                            Paused
                        </Badge>
                    )}
                </div>
                <p className="text-text-secondary text-sm">
                    Every {labelOf(CADENCE, s.cadence) ?? s.cadence} ·{" "}
                    {analysisLabel(s) || "Code"}·{" "}
                    {(!s.analyses || s.analyses.includes("code")) &&
                        (labelOf(MODE, s.mode) ?? "what changed") + ", "}
                    {limit}
                    {model && " on " + model}
                </p>
                <p className="text-text-tertiary text-xs">
                    {s.enabled
                        ? `Next ${whenUtc(next)} · ${formatDistanceToNow(next, { addSuffix: true })}`
                        : "No run until it is turned back on"}
                </p>
                {s.lastError && (
                    <p className="text-danger text-xs">
                        Last run: {s.lastError}
                    </p>
                )}
            </div>

            <div className="flex shrink-0 items-center gap-1">
                <Switch
                    size="sm"
                    checked={s.enabled}
                    loading={busy}
                    disabled={busy}
                    aria-label={
                        s.enabled ? "Pause schedule" : "Resume schedule"
                    }
                    onCheckedChange={onToggle}
                />
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button
                            size="icon-sm"
                            variant="cancel"
                            disabled={busy}
                            aria-label={`Actions for ${name}`}>
                            <MoreHorizontalIcon />
                        </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end">
                        <DropdownMenuItem onSelect={onEdit}>
                            Edit
                        </DropdownMenuItem>
                        <DropdownMenuItem
                            className="text-danger"
                            onSelect={onRemove}>
                            Remove
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
        </li>
    );
};

/** A select that sits inside a sentence: as wide as its value. */
const Slot = ({
    label,
    value,
    onChange,
    disabled,
    placeholder,
    children,
}: {
    label: string;
    value: string;
    onChange: (value: string) => void;
    disabled?: boolean;
    placeholder?: string;
    children: ReactNode;
}) => (
    <Select value={value} disabled={disabled} onValueChange={onChange}>
        <SelectTrigger
            size="sm"
            aria-label={label}
            className="text-text-primary inline-flex w-auto max-w-full gap-1.5 px-3 font-medium whitespace-nowrap">
            <SelectValue placeholder={placeholder} />
        </SelectTrigger>
        <SelectContent>{children}</SelectContent>
    </Select>
);

const Composer = ({
    teamId,
    repositories,
    schedule,
    models,
    routingLabel,
    canCancel,
    onCancel,
    onSaved,
}: {
    teamId?: string;
    repositories: Array<{ id: string | number; name: string }>;
    schedule?: SecurityScanSchedule;
    models: Array<{ id: string; label: string }>;
    routingLabel: string;
    canCancel: boolean;
    onCancel: () => void;
    onSaved: () => Promise<void>;
}) => {
    const [policies, setPolicies] = useState(
        schedule?.businessPolicies?.join("\n") ?? "",
    );
    const businessPolicies = policyLines(policies);
    const [clearLegacyNote, setClearLegacyNote] = useState(false);
    const [repositoryId, setRepositoryId] = useState(
        schedule && !isCloudTarget(schedule.repository)
            ? schedule.repository.id
            : "",
    );
    const [cadence, setCadence] = useState<ScanCadence>(
        schedule?.cadence ?? "weekly",
    );
    // A schedule capped in tokens (a model without a known price) keeps
    // its unit: saving never trades its cap for a dollar amount.
    const [limitBy, setLimitBy] = useState<"usd" | "tokens">(
        schedule?.budget.maxUsd === undefined &&
            schedule?.budget.maxTokens !== undefined
            ? "tokens"
            : "usd",
    );
    const [rawLimit, setRawLimit] = useState(
        limitBy === "tokens"
            ? String(schedule?.budget.maxTokens)
            : schedule?.budget.maxUsd !== undefined
              ? String(schedule.budget.maxUsd)
              : schedule
                ? ""
                : "20",
    );
    const [mode, setMode] = useState<SecurityScanMode>(
        schedule?.mode ?? "incremental",
    );
    const owner = schedule?.teamId ?? teamId;
    const dependencies = useDependenciesChoice(
        useAnalysisSelection(schedule ?? NEW_SCAN),
        {
            teamId: owner,
            repositoryId: repositoryId || undefined,
            keep: !!schedule,
        },
    );
    const { choice } = dependencies;
    const target = useScanTarget(choice);
    const { cloudOnly } = target;
    // A saved schedule keeps what it runs on: anything else is another one.
    const onAccounts = !!schedule && isCloudTarget(schedule.repository);
    const needsRepository = schedule ? !onAccounts : target.needsRepository;
    const movedTarget = onAccounts && !cloudOnly;
    const [includeLinkedRepositories, setIncludeLinkedRepositories] = useState(
        schedule?.includeLinkedRepositories ?? false,
    );
    const [modelId, setModelId] = useState(schedule?.modelId ?? ROUTING_MODEL);
    const [saving, setSaving] = useState(false);
    const [error, setError] = useState<string>();

    // A number typed in one unit is never read in the other: a $5 cap must
    // not become 5 tokens.
    const changeUnit = (unit: "usd" | "tokens") => {
        if (unit === limitBy) return;
        setLimitBy(unit);
        setRawLimit("");
    };
    const { value: limit, error: limitError } = parseScanLimit(
        rawLimit.trim(),
        limitBy,
    );
    const limitText =
        limitBy === "tokens"
            ? `${limit?.toLocaleString()} tokens`
            : `$${limit}`;
    const [openedAt] = useState(() => new Date());
    const firstRun = nextRunAt(cadence, openedAt);
    const ready =
        !policyError(businessPolicies) &&
        !!owner &&
        (!needsRepository || !!repositoryId) &&
        !movedTarget &&
        choice.valid &&
        !dependencies.loading &&
        limit !== undefined &&
        !limitError;

    const save = async () => {
        if (!ready || !owner) return;
        setSaving(true);
        setError(undefined);
        try {
            await dependencies.commit();
            await saveSecurityScanSchedule({
                teamId: owner,
                businessPolicies,
                ...(clearLegacyNote && { customInstructions: "" }),
                ...(needsRepository && { repositoryId }),
                cadence,
                analyses: choice.analyses,
                includeLinkedRepositories:
                    choice.linked && includeLinkedRepositories,
                contextProfile: choice.contextProfile,

                ...(limitBy === "tokens"
                    ? { maxTokens: limit }
                    : { maxUsd: limit }),
                ...(choice.code && { mode }),

                ...(modelId === ROUTING_MODEL ? {} : { modelId }),
            });
            await onSaved();
        } catch (e) {
            const message =
                extractRejectionMessage(e) ??
                "We couldn't save the schedule. Try again.";
            // The model has no known price: a USD cap can't hold, so the
            // limit moves to tokens and the API's explanation stays.
            if (isNoKnownPriceMessage(message)) changeUnit("tokens");
            setError(message);
        } finally {
            setSaving(false);
        }
    };

    const line =
        "text-text-secondary flex flex-wrap items-center gap-x-2 gap-y-2 text-sm leading-8";

    return (
        <form
            className="space-y-2"
            onSubmit={(ev) => {
                ev.preventDefault();
                save();
            }}>
            <p className="text-text-tertiary text-xs font-medium tracking-wide uppercase">
                {schedule ? "Edit schedule" : "New schedule"}
            </p>

            <div className={line}>
                <span>Scan</span>
                {needsRepository ? (
                    <Slot
                        label="Repository"
                        value={repositoryId}
                        disabled={saving || !!schedule}
                        placeholder="a repository"
                        onChange={setRepositoryId}>
                        {repositories.map((repo) => (
                            <SelectItem key={repo.id} value={String(repo.id)}>
                                {repo.name}
                            </SelectItem>
                        ))}
                    </Slot>
                ) : (
                    <span className="text-text-primary font-medium">
                        your cloud accounts
                    </span>
                )}
                <span>every</span>
                <Slot
                    label="Cadence"
                    value={cadence}
                    disabled={saving}
                    onChange={(v) => setCadence(v as ScanCadence)}>
                    <SelectItem value="daily">day</SelectItem>
                    <SelectItem value="weekly">week</SelectItem>
                </Slot>
                {choice.code && (
                    <>
                        <span>reading</span>
                        <Slot
                            label="What to read"
                            value={mode}
                            disabled={saving}
                            onChange={(v) => setMode(v as SecurityScanMode)}>
                            <SelectItem value="incremental">
                                what changed
                            </SelectItem>
                            <SelectItem value="full">
                                the whole repository
                            </SelectItem>
                        </Slot>
                    </>
                )}
            </div>

            <WhatToCheck choice={choice} disabled={saving} />
            {schedule && dependencies.firstTime && (
                <p role="note" className="text-warning text-xs">
                    Until now this schedule only listed the packages. Once
                    saved, it also checks them on OSV.dev.
                </p>
            )}
            {choice.cloud && (
                <WhichAccount
                    teamId={owner}
                    repositoryId={
                        needsRepository ? repositoryId || undefined : undefined
                    }
                    choice={choice}
                    cloudOnly={cloudOnly}
                    disabled={saving}
                />
            )}
            {choice.linked && (
                <IncludeLinkedRepositories
                    code={choice.code}
                    checked={includeLinkedRepositories}
                    disabled={saving}
                    onChange={setIncludeLinkedRepositories}
                />
            )}

            {schedule?.customInstructions && (
                <label className="text-text-secondary flex items-start gap-2 text-xs">
                    <input
                        type="checkbox"
                        disabled={saving}
                        checked={clearLegacyNote}
                        onChange={(e) => setClearLegacyNote(e.target.checked)}
                    />
                    <span className="min-w-0 [overflow-wrap:anywhere]">
                        Remove saved report note “{schedule.customInstructions}”
                    </span>
                </label>
            )}
            <BusinessPolicies
                value={policies}
                onChange={setPolicies}
                linked={choice.linked && includeLinkedRepositories}
                disabled={saving}
            />
            <div className={line}>
                <span>Stop each run at</span>
                <span
                    className={
                        limitBy === "tokens"
                            ? "inline-block w-32"
                            : "inline-block w-24"
                    }>
                    <Input
                        size="md"
                        aria-label={
                            limitBy === "tokens"
                                ? "Limit per run in tokens"
                                : "Limit per run in USD"
                        }
                        inputMode="decimal"
                        value={rawLimit}
                        error={limitError}
                        disabled={saving}
                        leftIcon={
                            limitBy === "usd" ? (
                                <span className="text-sm">$</span>
                            ) : undefined
                        }
                        className={
                            limitBy === "usd" ? "h-8 pr-3 pl-8" : "h-8 px-3"
                        }
                        onChange={(ev) => setRawLimit(ev.target.value)}
                    />
                </span>
                <Slot
                    label="Limit unit"
                    value={limitBy}
                    disabled={saving}
                    onChange={(v) => changeUnit(v as "usd" | "tokens")}>
                    <SelectItem value="usd">in USD</SelectItem>
                    <SelectItem value="tokens">in tokens</SelectItem>
                </Slot>
                <span>on</span>
                <Slot
                    label="Model"
                    value={modelId}
                    disabled={saving}
                    onChange={setModelId}>
                    <SelectItem value={ROUTING_MODEL}>
                        {routingLabel}
                    </SelectItem>
                    {models.map((m) => (
                        <SelectItem key={m.id} value={m.id}>
                            {m.label}
                        </SelectItem>
                    ))}
                </Slot>
            </div>

            {limitError && <p className="text-danger text-xs">{limitError}</p>}
            {limitBy === "usd" && (
                <ScanPriceNote
                    teamId={owner}
                    modelId={modelId === ROUTING_MODEL ? undefined : modelId}
                />
            )}
            {error && (
                <Alert variant="danger">
                    <XCircleIcon />
                    <AlertDescription>{error}</AlertDescription>
                </Alert>
            )}

            <div className="border-card-lv3/60 mt-3 flex flex-wrap items-center justify-between gap-3 border-t pt-4">
                <p className="text-text-tertiary min-w-0 flex-1 text-xs">
                    {movedTarget
                        ? "This schedule reads only your cloud accounts. To check a repository, add another schedule."
                        : !ready
                          ? needsRepository
                              ? "Pick a repository and a limit to see when it first runs."
                              : "Pick an account and a limit to see when it first runs."
                          : `${
                                schedule && !schedule.enabled
                                    ? "Paused: saving keeps it paused until it is turned back on."
                                    : `${schedule ? "Once saved, the next" : "First"} scan is ${whenUtc(firstRun)}.`
                            } Each run stops at ${limitText}${
                                !choice.code
                                    ? "."
                                    : mode === "incremental"
                                      ? " and reads only files changed since the last."
                                      : " and reads the whole repository."
                            }`}
                </p>
                <div className="flex shrink-0 gap-2">
                    {canCancel && (
                        <Button
                            size="sm"
                            variant="cancel"
                            disabled={saving}
                            onClick={onCancel}>
                            Cancel
                        </Button>
                    )}
                    <Button
                        size="sm"
                        variant="primary"
                        type="submit"
                        loading={saving}
                        disabled={!ready || saving}>
                        {schedule ? "Save changes" : "Add schedule"}
                    </Button>
                </div>
            </div>
        </form>
    );
};
