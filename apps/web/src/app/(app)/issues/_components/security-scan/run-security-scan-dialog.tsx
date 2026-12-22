"use client";

import { useMemo, useState } from "react";
import { Alert, AlertDescription } from "@components/ui/alert";
import { Badge } from "@components/ui/badge";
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
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { toast } from "@components/ui/toaster/use-toast";
import { useGetSelectedRepositories } from "@services/codeManagement/hooks";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    securityScansPath,
    startSecurityScan,
} from "@services/security-scans/fetch";
import type { SecurityScanMode } from "@services/security-scans/types";
import { useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { AlertTriangleIcon, ShieldIcon, XCircleIcon } from "lucide-react";
import { useAuth } from "src/core/providers/auth.provider";
import { usePermissions } from "src/core/providers/permissions.provider";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { extractRejectionMessage } from "src/core/utils/extract-error-message";
import { hasPermission } from "src/core/utils/permission-map";

import {
    ContextOptions,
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
    ScanForecast,
    ScanPlanLine,
} from "../../../deep-scan/_components/scan-forecast";
import { useScanModels } from "../../../deep-scan/_components/use-scan-models";
import { isNoKnownPriceMessage, parseScanLimit } from "./format";

type LimitBy = "usd" | "tokens";

/** The Deep scan routing's model: no pick. */
const ROUTING_MODEL = "__routing";

/**
 * "Run deep scan" button and its dialog. Starting a scan is its own
 * permission, granted per repository, so the button hides without it and the
 * picker lists only the repositories it covers.
 */
export const RunSecurityScanButton = ({
    repositoryId,
}: {
    /** The repository the page shows: the dialog starts on it. */
    repositoryId?: string;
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
                    onClose={() => setOpen(false)}
                />
            )}
        </>
    );
};

const RunSecurityScanDialog = ({
    initialRepositoryId = "",
    onClose,
}: {
    initialRepositoryId?: string;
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
    const choice = useAnalysisSelection();
    const [includeLinkedRepositories, setIncludeLinkedRepositories] =
        useState(false);
    const [modelId, setModelId] = useState(ROUTING_MODEL);
    const scanModels = useScanModels();
    const [limitBy, setLimitBy] = useState<LimitBy>("usd");
    // No limit is a choice, never the default: Start waits for a limit or
    // for the box below to be ticked.
    const [maxUsd, setMaxUsd] = useState("");
    const [maxTokens, setMaxTokens] = useState("");
    const [noLimit, setNoLimit] = useState(false);
    const [policies, setPolicies] = useState("");
    const businessPolicies = policyLines(policies);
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
    const blockedBecause = !limitChosen
        ? "Choose a usage limit, or tick Run without a limit."
        : choice.cloud && !choice.valid
          ? "Choose a cloud environment, or untick Cloud environments."
          : undefined;

    const canSubmit =
        !policyError(businessPolicies) &&
        !!teamId &&
        !!repositoryId &&
        choice.valid &&
        !limitError &&
        limitChosen &&
        !submitting;

    const submit = async () => {
        if (!canSubmit) return;

        setSubmitting(true);
        setApiError(undefined);

        try {
            await startSecurityScan({
                ...(businessPolicies.length && { businessPolicies }),
                teamId,
                repositoryId,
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
            });

            await queryClient.invalidateQueries({
                queryKey: [securityScansPath()],
            });

            toast({
                variant: "success",
                title: "Deep scan started",
                description:
                    "Findings appear on this page as the scan stores them.",
            });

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
            }

            setApiError(message);
        } finally {
            setSubmitting(false);
        }
    };

    return (
        <Dialog open onOpenChange={(next) => !next && onClose()}>
            <DialogContent className="max-h-[92dvh] w-[calc(100%-2rem)] max-w-3xl gap-0 overflow-hidden p-0">
                <DialogHeader className="shrink-0 border-b px-6 py-4">
                    <DialogTitle className="flex items-center gap-2">
                        Run deep scan <Badge>Alpha</Badge>
                    </DialogTitle>
                    <DialogDescription className="sr-only">
                        Selected analyses share one AI model and spending limit.
                    </DialogDescription>
                </DialogHeader>

                <form
                    id="run-security-scan"
                    className="flex min-h-0 flex-col gap-4 overflow-y-auto px-6 py-4"
                    onSubmit={(ev) => {
                        ev.preventDefault();
                        submit();
                    }}>
                    <FormControl.Root>
                        <FormControl.Label htmlFor="security-scan-repository">
                            Repository
                        </FormControl.Label>
                        <FormControl.Input>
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
                                    setPolicies("");
                                    choice.setEnvironment("");
                                    setApiError(undefined);
                                }}
                            />
                        </FormControl.Input>
                        {!isLoadingRepositories &&
                            repositories.length === 0 && (
                                <FormControl.Helper>
                                    No repositories you can scan in this team.
                                </FormControl.Helper>
                            )}
                    </FormControl.Root>

                    {repositoryId && choice.linked && (
                        <IncludeLinkedRepositories
                            code={choice.code}
                            checked={includeLinkedRepositories}
                            disabled={submitting}
                            onChange={setIncludeLinkedRepositories}
                        />
                    )}

                    <ContextOptions
                        teamId={teamId}
                        repositoryId={repositoryId}
                        choice={choice}
                        disabled={submitting}
                    />
                    <div
                        className={`grid items-start gap-4 ${choice.code ? "md:grid-cols-[1fr_1.25fr_1fr]" : "sm:grid-cols-2"} [&>*]:min-w-0`}>
                        {choice.code && (
                            <FormControl.Root>
                                <FormControl.Label htmlFor="security-scan-mode">
                                    Code scope
                                </FormControl.Label>
                                <FormControl.Input>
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
                                            <span className="truncate">
                                                <SelectValue />
                                            </span>
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="incremental">
                                                Only new or changed files
                                            </SelectItem>
                                            <SelectItem value="full">
                                                All planned files
                                            </SelectItem>
                                        </SelectContent>
                                    </Select>
                                </FormControl.Input>
                            </FormControl.Root>
                        )}
                        <FormControl.Root>
                            <FormControl.Label htmlFor="security-scan-model">
                                Model
                            </FormControl.Label>
                            <FormControl.Input>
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
                                                {modelId === ROUTING_MODEL
                                                    ? scanModels.routingName
                                                    : undefined}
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
                            </FormControl.Input>
                        </FormControl.Root>
                        <FormControl.Root>
                            <FormControl.Label
                                htmlFor={`security-scan-max-${limitBy}`}>
                                Usage limit
                            </FormControl.Label>
                            <div className="ring-card-lv3 flex rounded-xl ring-1">
                                <FormControl.Input>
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
                                            limitBy === "usd" ? "20" : "500000"
                                        }
                                        value={
                                            limitBy === "usd"
                                                ? maxUsd
                                                : maxTokens
                                        }
                                        disabled={submitting || noLimit}
                                        error={limitError}
                                        onChange={(ev) =>
                                            (limitBy === "usd"
                                                ? setMaxUsd
                                                : setMaxTokens)(ev.target.value)
                                        }
                                    />
                                </FormControl.Input>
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
                                        <SelectItem value="usd">USD</SelectItem>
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
                            <label
                                htmlFor="security-scan-no-limit"
                                className="mt-1 flex w-fit cursor-pointer items-center gap-2 text-sm">
                                <Checkbox
                                    id="security-scan-no-limit"
                                    size="icon-xs"
                                    checked={noLimit}
                                    disabled={submitting}
                                    onCheckedChange={(on) => {
                                        setNoLimit(on === true);
                                        if (on === true) {
                                            setMaxUsd("");
                                            setMaxTokens("");
                                        }
                                    }}
                                />
                                Run without a limit
                            </label>
                        </FormControl.Root>
                    </div>
                    {noLimit && (
                        <Alert variant="warning">
                            <AlertTriangleIcon />
                            <AlertDescription>
                                Without a limit the scan reads every planned
                                file and spends what that takes.
                            </AlertDescription>
                        </Alert>
                    )}
                    {repositoryId && choice.code && (
                        <ScanPlanLine repositoryId={repositoryId} mode={mode} />
                    )}
                    {repositoryId && choice.code && (
                        <ScanForecast
                            repositoryId={repositoryId}
                            maxUsd={limitBy === "usd" ? limitValue : undefined}
                            modelId={
                                modelId === ROUTING_MODEL ? undefined : modelId
                            }
                            mode={mode}
                        />
                    )}
                    <BusinessPolicies
                        value={policies}
                        onChange={setPolicies}
                        linked={choice.linked && includeLinkedRepositories}
                        disabled={submitting}
                    />
                    {apiError && (
                        <Alert variant="danger">
                            <XCircleIcon />
                            <AlertDescription>{apiError}</AlertDescription>
                        </Alert>
                    )}
                </form>

                <DialogFooter className="bg-card-lv1 mt-0 shrink-0 items-center px-6 py-3">
                    {!canSubmit && blockedBecause && (
                        <p
                            id="security-scan-blocked"
                            role="status"
                            className="text-text-secondary mr-auto text-xs">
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
                            !canSubmit && blockedBecause
                                ? "security-scan-blocked"
                                : undefined
                        }
                        disabled={!canSubmit}>
                        Start scan
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};
