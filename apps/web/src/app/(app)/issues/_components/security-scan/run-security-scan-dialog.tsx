"use client";

import { useMemo, useState, type ReactNode } from "react";
import { Alert, AlertDescription } from "@components/ui/alert";
import { Button } from "@components/ui/button";
import { Checkbox } from "@components/ui/checkbox";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@components/ui/dialog";
import { FormControl } from "@components/ui/form-control";
import { Input } from "@components/ui/input";
import { Link } from "@components/ui/link";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { toast } from "@components/ui/toaster/use-toast";
import { isCloudTarget } from "@libs/security-scan/domain/cloud-target";
import { useGetSelectedRepositories } from "@services/codeManagement/hooks";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    saveSecurityScanSchedule,
    securityScanSchedulesPath,
    securityScansPath,
    startSecurityScan,
} from "@services/security-scans/fetch";
import { useSecurityScanSchedules } from "@services/security-scans/hooks";
import { useDependenciesChoice } from "@services/security-scans/package-check";
import {
    analysisLabel,
    type ScanCadence,
    type SecurityScan,
    type SecurityScanMode,
} from "@services/security-scans/types";
import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { ArrowLeftIcon, ShieldIcon, XCircleIcon } from "lucide-react";
import { useAuth } from "src/core/providers/auth.provider";
import { usePermissions } from "src/core/providers/permissions.provider";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { extractRejectionMessage } from "src/core/utils/extract-error-message";
import { hasPermission } from "src/core/utils/permission-map";

import {
    NEW_SCAN,
    useAnalysisSelection,
} from "../../../deep-scan/_components/application-context";
import {
    BusinessPolicies,
    policyError,
    policyLines,
} from "../../../deep-scan/_components/custom-instructions";
import { IncludeLinkedRepositories } from "../../../deep-scan/_components/include-linked-repositories";
import { RepositoryCombobox } from "../../../deep-scan/_components/repository-combobox";
import {
    useScanTarget,
    WhatToCheck,
    WhichAccount,
} from "../../../deep-scan/_components/scan-choices";
import {
    ScanForecast,
    ScanPlanLine,
} from "../../../deep-scan/_components/scan-forecast";
import { ScanPriceNote } from "../../../deep-scan/_components/scan-price-note";
import { useScanModels } from "../../../deep-scan/_components/use-scan-models";
import { isNoKnownPriceMessage, parseScanLimit } from "./format";

type LimitBy = "usd" | "tokens";

/** Where a scan stops unless the person changes it. */
const DEFAULT_MAX_USD = "20";

/** The Deep scan routing's model: no pick. */
const ROUTING_MODEL = "__routing";

/**
 * "Run deep scan" button and its dialog. Starting a scan is its own
 * permission, granted per repository, so the button hides without it and the
 * picker lists only the repositories it covers.
 */
export const RunSecurityScanButton = ({
    repositoryId,
    cloud,
    onStarted,
}: {
    /** The repository the page shows: the dialog starts on it. */
    repositoryId?: string;
    /** The page shows the team's cloud accounts: it starts on Cloud alone. */
    cloud?: boolean;
    onStarted?: (scan: SecurityScan) => void;
}) => {
    const canStartScan = usePermission(
        Action.Create,
        ResourceType.SecurityScan,
    );
    const [open, setOpen] = useState(false);

    if (!canStartScan) return null;

    return (
        <>
            <Button
                size="sm"
                variant="primary"
                leftIcon={<ShieldIcon />}
                onClick={() => setOpen(true)}>
                Run deep scan
            </Button>

            {open && (
                <RunSecurityScanDialog
                    initialRepositoryId={repositoryId}
                    cloud={cloud}
                    onStarted={onStarted}
                    onClose={() => setOpen(false)}
                />
            )}
        </>
    );
};

const RunSecurityScanDialog = ({
    initialRepositoryId = "",
    cloud,
    onStarted,
    onClose,
}: {
    initialRepositoryId?: string;
    cloud?: boolean;
    onStarted?: (scan: SecurityScan) => void;
    onClose: () => void;
}) => {
    const queryClient = useQueryClient();
    const { teamId } = useSelectedTeamId();
    const { organizationId } = useAuth();
    const permissions = usePermissions();

    const { data: allRepositories, isLoading: isLoadingRepositories } =
        useGetSelectedRepositories(teamId);

    const repositories = useMemo(() => {
        if (!organizationId || !Array.isArray(allRepositories)) return [];

        return allRepositories.filter((repo) =>
            hasPermission({
                permissions,
                organizationId,
                action: Action.Create,
                resource: ResourceType.SecurityScan,
                repoId: String(repo.id),
            }),
        );
    }, [allRepositories, organizationId, permissions]);

    const [pickedRepositoryId, setRepositoryId] = useState(initialRepositoryId);
    // Only one the picker offers: the page may show a repository this person
    // cannot scan, or one of another team.
    const repositoryId = repositories.some(
        (repo) => String(repo.id) === pickedRepositoryId,
    )
        ? pickedRepositoryId
        : "";
    const [mode, setMode] = useState<SecurityScanMode>("incremental");
    const dependencies = useDependenciesChoice(
        useAnalysisSelection(cloud ? { analyses: ["cloud"] } : NEW_SCAN),
        { teamId, repositoryId: repositoryId || undefined, keep: cloud },
    );
    const { choice } = dependencies;
    const { needsRepository, cloudOnly } = useScanTarget(choice);
    // The questions, or the settings behind "More options".
    const [showOptions, setShowOptions] = useState(false);
    const [includeLinkedRepositories, setIncludeLinkedRepositories] =
        useState(false);
    const [modelId, setModelId] = useState(ROUTING_MODEL);
    const scanModels = useScanModels();
    const [limitBy, setLimitBy] = useState<LimitBy>("usd");
    // It always stops somewhere: running without a limit is a choice made
    // in the options.
    const [maxUsd, setMaxUsd] = useState(DEFAULT_MAX_USD);
    const [maxTokens, setMaxTokens] = useState("");
    const [noLimit, setNoLimit] = useState(false);
    const [policies, setPolicies] = useState("");
    const businessPolicies = policyLines(policies);
    const [repeat, setRepeat] = useState<"never" | ScanCadence>("never");
    const schedules = useSecurityScanSchedules();
    // One schedule per repository: saving another here would replace it.
    const scheduled = schedules.data.find((s) =>
        needsRepository
            ? s.repository.id === repositoryId
            : s.teamId === teamId && isCloudTarget(s.repository),
    );
    const repeats = !scheduled && repeat !== "never";
    const [apiError, setApiError] = useState<string>();
    const [submitting, setSubmitting] = useState(false);

    // Text inputs read strictly: a number input reports what it cannot parse
    // ("20usd", "1e") as empty, which would start the scan with no limit.
    const limit = limitBy === "usd" ? maxUsd.trim() : maxTokens.trim();
    const parsed = parseScanLimit(limit, limitBy);
    // The API reads an omitted limit as no limit; the person chose it.
    const limitValue = noLimit ? undefined : parsed.value;
    const limitError = noLimit
        ? undefined
        : parsed.error?.replace(/,? or leave it empty/, "");
    const limitChosen = noLimit || (!!limit && parsed.value !== undefined);
    // Why Start waits, beside the button, so a disabled button explains itself.
    const blockedBecause = !choice.analyses.length
        ? "Choose what to check."
        : needsRepository && !repositoryId
          ? "Choose a repository."
          : dependencies.loading
            ? "Loading this repository’s choices."
            : !choice.valid
              ? "Choose a cloud account."
              : !limitChosen || limitError
                ? "Set where the scan stops, under More options."
                : repeats && noLimit
                  ? "A scan that repeats needs a limit. Set it under More options."
                  : policyError(businessPolicies)
                    ? "Fix the business policies, under More options."
                    : undefined;

    const canSubmit = !!teamId && !blockedBecause && !submitting;

    const submit = async () => {
        if (!canSubmit) return;

        setSubmitting(true);
        setApiError(undefined);

        try {
            await dependencies.commit();
            const payload = {
                ...(businessPolicies.length && { businessPolicies }),
                teamId,
                ...(needsRepository && { repositoryId }),
                analyses: choice.analyses,
                includeLinkedRepositories:
                    choice.linked && includeLinkedRepositories,
                contextProfile: choice.contextProfile || undefined,

                ...(choice.code && { mode }),
                ...(modelId === ROUTING_MODEL ? {} : { modelId }),
                ...(limitValue === undefined
                    ? {}
                    : limitBy === "usd"
                      ? { maxUsd: limitValue }
                      : { maxTokens: limitValue }),
            };
            const scan = await startSecurityScan(payload);
            // The scan is running by now: a schedule that fails is said, and
            // never starts it twice.
            const notRepeated =
                repeats &&
                (await saveSecurityScanSchedule({
                    ...payload,
                    cadence: repeat,
                    afterScan: true,
                }).then(
                    () => false,
                    () => true,
                ));
            if (repeats)
                await queryClient.invalidateQueries({
                    queryKey: [securityScanSchedulesPath()],
                });

            await queryClient.invalidateQueries({
                queryKey: [securityScansPath()],
            });

            toast(
                notRepeated
                    ? {
                          variant: "warning",
                          title: "Deep scan started, but it will not repeat",
                          description:
                              "We couldn't save the schedule. Add it in Setup, under Scheduled scans.",
                      }
                    : {
                          variant: "success",
                          title: "Deep scan started",
                          description: cloudOnly
                              ? "What it finds appears under Coverage, in Cloud."
                              : "Findings appear on this page as the scan stores them.",
                      },
            );

            onStarted?.(scan);
            onClose();
        } catch (error) {
            const message =
                extractRejectionMessage(error) ??
                "We couldn't start the scan. Try again.";

            // The org's model has no known price: a USD cap can't be enforced,
            // so move the form to tokens and keep the API's explanation.
            if (
                isAxiosError(error) &&
                error.response?.status === 400 &&
                isNoKnownPriceMessage(message)
            ) {
                setLimitBy("tokens");
                setShowOptions(true);
            }

            setApiError(message);
        } finally {
            setSubmitting(false);
        }
    };

    const repository = repositories.find(
        (repo) => String(repo.id) === repositoryId,
    );
    const limitText = noLimit
        ? "no limit"
        : !limitChosen
          ? "no stop set yet"
          : limitBy === "usd"
            ? `stops at $${limitValue}`
            : `stops at ${limitValue?.toLocaleString("en-US")} tokens`;
    const modelName =
        modelId === ROUTING_MODEL
            ? scanModels.routingName
            : (scanModels.nameOf(modelId) ?? "Your AI model");

    // Only a USD limit counts with the price.
    const priceNote = !noLimit && limitBy === "usd" && (
        <ScanPriceNote
            teamId={teamId}
            modelId={modelId === ROUTING_MODEL ? undefined : modelId}
        />
    );

    // What is behind "More options", with what was already changed there.
    const optionsSummary = [
        "Model",
        "limit",
        choice.code &&
            (mode === "full" ? "reads everything" : "reads only changes"),
        choice.linked &&
            (includeLinkedRepositories
                ? "linked repositories included"
                : "linked repositories"),
        businessPolicies.length
            ? `${businessPolicies.length} business ${businessPolicies.length === 1 ? "policy" : "policies"}`
            : "business policies",
    ]
        .filter(Boolean)
        .join(", ");

    return (
        <Dialog open onOpenChange={(next) => !next && onClose()}>
            <DialogContent className="max-h-[92dvh] w-[calc(100%-2rem)] max-w-xl gap-0 overflow-hidden p-0">
                <DialogHeader className="shrink-0 px-6 pt-5 pb-3">
                    <DialogTitle>Run deep scan</DialogTitle>
                    <DialogDescription>
                        It runs on your AI model, which may charge for it.
                    </DialogDescription>
                </DialogHeader>

                <form
                    id="run-security-scan"
                    className="flex min-h-0 flex-col gap-5 overflow-y-auto px-6 pb-5"
                    onSubmit={(ev) => {
                        ev.preventDefault();
                        submit();
                    }}>
                    {showOptions ? (
                        <>
                            <div className="flex items-center gap-2">
                                <Button
                                    type="button"
                                    size="icon-sm"
                                    variant="cancel"
                                    aria-label="Back to what to check"
                                    onClick={() => setShowOptions(false)}>
                                    <ArrowLeftIcon />
                                </Button>
                                <p className="text-text-secondary min-w-0 truncate text-sm">
                                    {[
                                        analysisLabel(choice),
                                        needsRepository && repository?.name,
                                    ]
                                        .filter(Boolean)
                                        .join(" in ")}
                                </p>
                            </div>
                            <div className="divide-card-lv3/60 divide-y">
                                <OptionRow
                                    title="Model"
                                    htmlFor="security-scan-model">
                                    <Select
                                        value={modelId}
                                        disabled={submitting}
                                        onValueChange={(v) => {
                                            setModelId(v);
                                            setApiError(undefined);
                                        }}>
                                        <SelectTrigger
                                            id="security-scan-model"
                                            className="h-10 px-3 [&_svg]:shrink-0"
                                            title={
                                                modelId === ROUTING_MODEL
                                                    ? scanModels.routingLabel
                                                    : scanModels.nameOf(modelId)
                                            }
                                            size="md"
                                            loading={scanModels.isLoading}>
                                            <span className="truncate">
                                                <SelectValue>
                                                    {modelName}
                                                </SelectValue>
                                            </span>
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value={ROUTING_MODEL}>
                                                {scanModels.routingLabel}
                                            </SelectItem>
                                            {scanModels.models.map((model) => (
                                                <SelectItem
                                                    key={model.id}
                                                    value={model.id}>
                                                    {model.label}
                                                </SelectItem>
                                            ))}
                                        </SelectContent>
                                    </Select>
                                </OptionRow>
                                <OptionRow
                                    title="Stop at"
                                    description="The scan keeps what it found and ends there."
                                    htmlFor={`security-scan-max-${limitBy}`}>
                                    <div className="ring-card-lv3 flex rounded-xl ring-1">
                                        <Input
                                            id={`security-scan-max-${limitBy}`}
                                            size="md"
                                            type="text"
                                            inputMode={
                                                limitBy === "usd"
                                                    ? "decimal"
                                                    : "numeric"
                                            }
                                            className="rounded-r-none px-3 ring-0 focus:relative focus:z-10"
                                            placeholder={
                                                limitBy === "usd"
                                                    ? DEFAULT_MAX_USD
                                                    : "500000"
                                            }
                                            value={limit}
                                            disabled={submitting || noLimit}
                                            error={limitError}
                                            onChange={(ev) =>
                                                (limitBy === "usd"
                                                    ? setMaxUsd
                                                    : setMaxTokens)(
                                                    ev.target.value,
                                                )
                                            }
                                        />
                                        <Select
                                            value={limitBy}
                                            disabled={submitting}
                                            onValueChange={(v) =>
                                                setLimitBy(v as LimitBy)
                                            }>
                                            <SelectTrigger
                                                aria-label="Limit unit"
                                                className="border-card-lv3 h-10 w-auto gap-2 rounded-l-none border-l px-3 ring-0 [&_svg]:mr-0"
                                                size="md">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="usd">
                                                    USD
                                                </SelectItem>
                                                <SelectItem value="tokens">
                                                    Tokens
                                                </SelectItem>
                                            </SelectContent>
                                        </Select>
                                    </div>
                                    {limitError && (
                                        <FormControl.Error>
                                            {limitError}
                                        </FormControl.Error>
                                    )}
                                    {priceNote && (
                                        <div className="mt-2">{priceNote}</div>
                                    )}
                                    <label
                                        htmlFor="security-scan-no-limit"
                                        className="mt-2 flex w-fit cursor-pointer items-center gap-2 text-sm">
                                        <Checkbox
                                            id="security-scan-no-limit"
                                            size="icon-xs"
                                            className="size-5 rounded-md"
                                            checked={noLimit}
                                            disabled={submitting}
                                            onCheckedChange={(on) =>
                                                setNoLimit(on === true)
                                            }
                                        />
                                        Run without a limit
                                    </label>
                                    {noLimit && (
                                        <p
                                            role="note"
                                            className="text-warning mt-1 text-xs">
                                            It spends whatever reading
                                            everything takes.
                                        </p>
                                    )}
                                </OptionRow>
                                {choice.code && (
                                    <OptionRow
                                        title="Read"
                                        description="What changed since the last scan, or everything."
                                        htmlFor="security-scan-mode">
                                        <Select
                                            value={mode}
                                            disabled={submitting}
                                            onValueChange={(v) =>
                                                setMode(v as SecurityScanMode)
                                            }>
                                            <SelectTrigger
                                                id="security-scan-mode"
                                                className="h-10 px-3 [&_svg]:shrink-0"
                                                size="md">
                                                <SelectValue />
                                            </SelectTrigger>
                                            <SelectContent>
                                                <SelectItem value="incremental">
                                                    Only changes
                                                </SelectItem>
                                                <SelectItem value="full">
                                                    Everything
                                                </SelectItem>
                                            </SelectContent>
                                        </Select>
                                        {repositoryId && (
                                            <div className="mt-2 space-y-1">
                                                <ScanPlanLine
                                                    repositoryId={repositoryId}
                                                    mode={mode}
                                                />
                                                <ScanForecast
                                                    repositoryId={repositoryId}
                                                    maxUsd={
                                                        limitBy === "usd"
                                                            ? limitValue
                                                            : undefined
                                                    }
                                                    modelId={
                                                        modelId ===
                                                        ROUTING_MODEL
                                                            ? undefined
                                                            : modelId
                                                    }
                                                    mode={mode}
                                                />
                                            </div>
                                        )}
                                    </OptionRow>
                                )}
                            </div>
                            {choice.linked && (
                                <IncludeLinkedRepositories
                                    code={choice.code}
                                    checked={includeLinkedRepositories}
                                    disabled={submitting}
                                    onChange={setIncludeLinkedRepositories}
                                />
                            )}
                            <BusinessPolicies
                                value={policies}
                                onChange={setPolicies}
                                linked={
                                    choice.linked && includeLinkedRepositories
                                }
                                disabled={submitting}
                            />
                        </>
                    ) : (
                        <>
                            <WhatToCheck
                                choice={choice}
                                disabled={submitting}
                            />
                            {needsRepository && (
                                <div className="flex flex-col gap-2">
                                    <label
                                        htmlFor="security-scan-repository"
                                        className="text-sm font-semibold">
                                        In which repository?
                                    </label>
                                    <RepositoryCombobox
                                        id="security-scan-repository"
                                        options={repositories.map((repo) => ({
                                            id: String(repo.id),
                                            fullName: `${repo.organizationName}/${repo.name}`,
                                        }))}
                                        value={repositoryId}
                                        disabled={submitting}
                                        loading={isLoadingRepositories}
                                        placeholder="Choose a repository"
                                        className="w-full"
                                        onChange={(v) => {
                                            setRepositoryId(v);
                                            setApiError(undefined);
                                        }}
                                    />
                                    {!isLoadingRepositories &&
                                        repositories.length === 0 && (
                                            <p className="text-text-secondary text-xs">
                                                No repositories you can scan in
                                                this team.
                                            </p>
                                        )}
                                </div>
                            )}
                            {choice.cloud && (
                                <WhichAccount
                                    teamId={teamId}
                                    repositoryId={
                                        needsRepository
                                            ? repositoryId || undefined
                                            : undefined
                                    }
                                    choice={choice}
                                    cloudOnly={cloudOnly}
                                    disabled={submitting}
                                />
                            )}
                            <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
                                <div className="min-w-0 flex-1 basis-60">
                                    <label
                                        htmlFor="security-scan-repeat"
                                        className="text-sm font-semibold">
                                        Repeat
                                    </label>
                                    <p className="text-text-secondary text-xs">
                                        {scheduled ? (
                                            <>
                                                {scheduled.enabled
                                                    ? "Already scheduled."
                                                    : "Already scheduled, and paused."}{" "}
                                                <Link href="/deep-scan?view=setup">
                                                    Change it in Setup
                                                </Link>
                                            </>
                                        ) : repeats ? (
                                            `The same scan at 03:00 UTC. Each one ${limitText}.`
                                        ) : (
                                            "Run this scan again on its own."
                                        )}
                                    </p>
                                </div>
                                <div className="w-40 shrink-0">
                                    <Select
                                        value={
                                            scheduled
                                                ? scheduled.cadence
                                                : repeat
                                        }
                                        disabled={
                                            submitting ||
                                            !!scheduled ||
                                            !schedules.isFetched ||
                                            schedules.isError
                                        }
                                        onValueChange={(v) =>
                                            setRepeat(v as typeof repeat)
                                        }>
                                        <SelectTrigger
                                            id="security-scan-repeat"
                                            className="h-10 px-3 [&_svg]:shrink-0"
                                            size="md">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="never">
                                                Never
                                            </SelectItem>
                                            <SelectItem value="daily">
                                                Every day
                                            </SelectItem>
                                            <SelectItem value="weekly">
                                                Every week
                                            </SelectItem>
                                        </SelectContent>
                                    </Select>
                                </div>
                            </div>
                            <div className="border-card-lv3/60 flex items-center justify-between gap-3 border-t pt-4 text-sm">
                                <div className="min-w-0">
                                    <p>
                                        {modelName} · {limitText}
                                    </p>
                                    <p className="text-text-secondary text-xs">
                                        {optionsSummary}
                                    </p>
                                </div>
                                <Button
                                    type="button"
                                    size="sm"
                                    variant="helper"
                                    className="shrink-0"
                                    onClick={() => setShowOptions(true)}>
                                    More options
                                </Button>
                            </div>
                            {priceNote}
                        </>
                    )}
                    {apiError && (
                        <Alert variant="danger">
                            <XCircleIcon />
                            <AlertDescription>{apiError}</AlertDescription>
                        </Alert>
                    )}
                </form>

                <DialogFooter className="bg-card-lv1 mt-0 shrink-0 flex-wrap items-center px-6 py-3 sm:flex-nowrap">
                    {blockedBecause && (
                        <p
                            id="security-scan-blocked"
                            role="status"
                            className="text-text-secondary mr-auto w-full text-xs sm:w-auto">
                            {blockedBecause}
                        </p>
                    )}
                    <Button size="md" variant="cancel" onClick={onClose}>
                        Cancel
                    </Button>
                    <Button
                        size="md"
                        variant="primary"
                        type="submit"
                        form="run-security-scan"
                        leftIcon={<ShieldIcon />}
                        loading={submitting}
                        aria-describedby={
                            blockedBecause ? "security-scan-blocked" : undefined
                        }
                        disabled={!canSubmit}>
                        Start scan
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

/** One setting behind "More options": what it is on the left, its control on the right. */
const OptionRow = ({
    title,
    description,
    htmlFor,
    children,
}: {
    title: string;
    description?: string;
    htmlFor: string;
    children: ReactNode;
}) => (
    <div className="grid gap-x-6 gap-y-2 py-3 sm:grid-cols-[minmax(0,1fr)_15rem]">
        <div className="min-w-0">
            <label htmlFor={htmlFor} className="text-sm font-medium">
                {title}
            </label>
            {description && (
                <p className="text-text-secondary text-xs">{description}</p>
            )}
        </div>
        <div className="min-w-0">{children}</div>
    </div>
);
