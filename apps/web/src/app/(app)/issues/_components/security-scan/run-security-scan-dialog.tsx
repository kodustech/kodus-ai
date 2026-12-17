"use client";

import { useMemo, useState } from "react";
import { Alert, AlertDescription } from "@components/ui/alert";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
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
    estimateSecurityScan,
    securityScansPath,
    startSecurityScan,
} from "@services/security-scans/fetch";
import type {
    SecurityScan,
    SecurityScanMode,
} from "@services/security-scans/types";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isAxiosError } from "axios";
import { ShieldIcon, XCircleIcon } from "lucide-react";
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
    CustomInstructions,
    policyError,
    policyLines,
} from "../../../deep-scan/_components/custom-instructions";
import { IncludeLinkedRepositories } from "../../../deep-scan/_components/include-linked-repositories";
import { RepositoryCombobox } from "../../../deep-scan/_components/repository-combobox";
import { ScanCost } from "../../../deep-scan/_components/scan-cost";
import { useScanModels } from "../../../deep-scan/_components/use-scan-models";
import {
    formatTokenCount,
    isNoKnownPriceMessage,
    parseScanLimit,
} from "./format";

type LimitBy = "usd" | "tokens";

/** The Deep scan routing's model: no pick. */
const ROUTING_MODEL = "__routing";

/**
 * "Run deep scan" button and its dialog. Starting a scan is its own
 * permission, granted per repository, so the button hides without it and the
 * picker lists only the repositories it covers.
 */
export const RunSecurityScanButton = ({
    history,
}: {
    history: SecurityScan[];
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
                    history={history}
                    onClose={() => setOpen(false)}
                />
            )}
        </>
    );
};

const RunSecurityScanDialog = ({
    onClose,
    history,
}: {
    onClose: () => void;
    history: SecurityScan[];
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

    const [repositoryId, setRepositoryId] = useState("");
    const [mode, setMode] = useState<SecurityScanMode>("incremental");
    const choice = useAnalysisSelection();
    const [includeLinkedRepositories, setIncludeLinkedRepositories] =
        useState(false);
    const [modelId, setModelId] = useState(ROUTING_MODEL);
    const scanModels = useScanModels();
    const [limitBy, setLimitBy] = useState<LimitBy>("usd");
    // Both optional: left empty, the scan covers the whole repository.
    const [maxUsd, setMaxUsd] = useState("");
    const [maxTokens, setMaxTokens] = useState("");
    const [policies, setPolicies] = useState("");
    const businessPolicies = policyLines(policies);
    const [customInstructions, setCustomInstructions] = useState("");
    const [apiError, setApiError] = useState<string>();
    const [submitting, setSubmitting] = useState(false);

    // Text inputs read strictly: a number input reports what it cannot parse
    // ("20usd", "1e") as empty, which would start the scan with no limit.
    const limit = limitBy === "usd" ? maxUsd.trim() : maxTokens.trim();
    const { value: limitValue, error: limitError } = parseScanLimit(
        limit,
        limitBy,
    );

    const selectedModel = modelId === ROUTING_MODEL ? undefined : modelId;
    const quote = useQuery({
        queryKey: [
            "deep-scan-estimate",
            organizationId,
            teamId,
            repositoryId,
            selectedModel,
            choice.code,
            choice.analyses.length,
        ],
        enabled:
            !!organizationId &&
            !!teamId &&
            !!repositoryId &&
            choice.analyses.length > 0,
        queryFn: () =>
            estimateSecurityScan({
                teamId,
                repositoryId,
                modelId: selectedModel,
                analyses: choice.analyses,
            }),
        staleTime: 60_000,
        retry: false,
        refetchOnWindowFocus: false,
    });

    const canSubmit =
        !policyError(businessPolicies) &&
        !!teamId &&
        !!repositoryId &&
        choice.valid &&
        !limitError &&
        (!limit || limitValue !== undefined) &&
        !submitting;

    const submit = async () => {
        if (!canSubmit) return;

        setSubmitting(true);
        setApiError(undefined);

        try {
            await startSecurityScan({
                ...(businessPolicies.length && { businessPolicies }),
                ...(customInstructions.trim() && {
                    customInstructions: customInstructions.trim(),
                }),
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
            <DialogContent className="max-h-[92dvh] w-[calc(100%-2rem)] max-w-xl gap-0 overflow-hidden p-0">
                <DialogHeader className="shrink-0 border-b px-6 py-4">
                    <DialogTitle className="flex items-center gap-2">
                        Run deep scan <Badge>Alpha</Badge>
                    </DialogTitle>
                    <DialogDescription>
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
                                    setCustomInstructions("");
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

                    <ContextOptions
                        teamId={teamId}
                        repositoryId={repositoryId}
                        choice={choice}
                        disabled={submitting}
                    />
                    {choice.linked && (
                        <IncludeLinkedRepositories
                            code={choice.code}
                            checked={includeLinkedRepositories}
                            disabled={submitting}
                            onChange={setIncludeLinkedRepositories}
                        />
                    )}

                    {choice.code && (
                        <>
                            <FormControl.Root>
                                <FormControl.Label htmlFor="security-scan-mode">
                                    What to read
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
                                            size="md">
                                            <SelectValue />
                                        </SelectTrigger>
                                        <SelectContent>
                                            <SelectItem value="incremental">
                                                Only what changed or was never
                                                read
                                            </SelectItem>
                                            <SelectItem value="full">
                                                The whole repository again
                                            </SelectItem>
                                        </SelectContent>
                                    </Select>
                                </FormControl.Input>
                                <FormControl.Helper>
                                    {mode === "incremental"
                                        ? "A file is read again when it, or a file its last reading leaned on, changed."
                                        : "Use it after switching to a stronger model, or to start over."}
                                </FormControl.Helper>
                            </FormControl.Root>
                        </>
                    )}
                    <div className="grid items-start gap-4 sm:grid-cols-2 [&>*]:min-w-0">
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
                                        size="md"
                                        loading={scanModels.isLoading}>
                                        <SelectValue />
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
                            <FormControl.Helper>
                                Applies to this run only.
                            </FormControl.Helper>
                        </FormControl.Root>

                        {limitBy === "usd" ? (
                            <FormControl.Root>
                                <FormControl.Label htmlFor="security-scan-max-usd">
                                    Spend limit (USD, optional)
                                </FormControl.Label>
                                <FormControl.Input>
                                    <Input
                                        id="security-scan-max-usd"
                                        size="md"
                                        type="text"
                                        inputMode="decimal"
                                        min={1}
                                        step="any"
                                        placeholder="No limit"
                                        value={maxUsd}
                                        disabled={submitting}
                                        error={limitError}
                                        leftIcon={
                                            <span className="text-text-secondary text-sm">
                                                $
                                            </span>
                                        }
                                        onChange={(ev) =>
                                            setMaxUsd(ev.target.value)
                                        }
                                    />
                                </FormControl.Input>
                                {limitError ? (
                                    <FormControl.Error>
                                        {limitError}
                                    </FormControl.Error>
                                ) : (
                                    <FormControl.Helper>
                                        Leave blank for no cap.
                                    </FormControl.Helper>
                                )}
                                <LimitToggle
                                    label="Limit by tokens instead"
                                    onClick={() => setLimitBy("tokens")}
                                />
                            </FormControl.Root>
                        ) : (
                            <FormControl.Root>
                                <FormControl.Label htmlFor="security-scan-max-tokens">
                                    Token limit (optional)
                                </FormControl.Label>
                                <FormControl.Input>
                                    <Input
                                        id="security-scan-max-tokens"
                                        size="md"
                                        type="text"
                                        inputMode="numeric"
                                        min={1}
                                        step={1}
                                        placeholder="No limit"
                                        value={maxTokens}
                                        disabled={submitting}
                                        error={limitError}
                                        onChange={(ev) =>
                                            setMaxTokens(ev.target.value)
                                        }
                                    />
                                </FormControl.Input>
                                {limitError ? (
                                    <FormControl.Error>
                                        {limitError}
                                    </FormControl.Error>
                                ) : (
                                    <FormControl.Helper>
                                        {limit
                                            ? `${formatTokenCount(limitValue ?? 0)} input and output tokens.`
                                            : "Leave blank for no cap."}
                                    </FormControl.Helper>
                                )}
                                <LimitToggle
                                    label="Limit by USD instead"
                                    onClick={() => setLimitBy("usd")}
                                />
                            </FormControl.Root>
                        )}
                    </div>
                    <BusinessPolicies
                        value={policies}
                        onChange={setPolicies}
                        linked={choice.linked && includeLinkedRepositories}
                        disabled={submitting}
                    />
                    <CustomInstructions
                        value={customInstructions}
                        onChange={setCustomInstructions}
                        disabled={submitting}
                    />
                    {apiError && (
                        <Alert variant="danger">
                            <XCircleIcon />
                            <AlertDescription>{apiError}</AlertDescription>
                        </Alert>
                    )}
                </form>

                <ScanCost
                    quote={quote.data}
                    loading={quote.isLoading}
                    history={history}
                    scope={
                        repositoryId && teamId && choice.valid
                            ? {
                                  businessPolicies,
                                  customInstructions: customInstructions.trim(),
                                  repositoryId,
                                  teamId,
                                  mode: choice.code ? mode : "incremental",
                                  analyses: choice.analyses,
                                  modelId:
                                      modelId === ROUTING_MODEL
                                          ? undefined
                                          : modelId,
                                  contextProfile: choice.contextProfile,
                                  linked:
                                      choice.linked &&
                                      includeLinkedRepositories,
                              }
                            : undefined
                    }
                    cap={
                        limitValue === undefined
                            ? undefined
                            : { unit: limitBy, value: limitValue }
                    }
                />
                <DialogFooter className="bg-card-lv1 mt-0 shrink-0 items-center px-6 py-3">
                    <span className="text-text-secondary mr-auto text-xs">
                        {choice.analyses.length} selected
                    </span>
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
                        disabled={!canSubmit}>
                        Start scan
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};

const LimitToggle = ({
    label,
    onClick,
}: {
    label: string;
    onClick: () => void;
}) => (
    <button
        type="button"
        onClick={onClick}
        className="text-primary-light mt-2 w-fit text-xs underline-offset-2 hover:underline">
        {label}
    </button>
);
