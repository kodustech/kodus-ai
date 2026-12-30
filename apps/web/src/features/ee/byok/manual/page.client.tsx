"use client";

import { Suspense, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { AiProvidersPageSkeleton } from "@components/system/page-skeletons";
import { Alert, AlertDescription } from "@components/ui/alert";
import { Button } from "@components/ui/button";
import { Card, CardContent, CardHeader } from "@components/ui/card";
import { FormControl } from "@components/ui/form-control";
import { magicModal } from "@components/ui/magic-modal";
import { Page } from "@components/ui/page";
import { Skeleton } from "@components/ui/skeleton";
import { toast } from "@components/ui/toaster/use-toast";
import { zodResolver } from "@hookform/resolvers/zod";
import {
    createOrUpdateOrganizationParameter,
    testBYOK,
    testBYOKModel,
    type LLMConfigStatus,
    type TestBYOKResult,
} from "@services/organizationParameters/fetch";
import { OrganizationParametersConfigKey } from "@services/parameters/types";
import { formatUsd } from "@services/usage/format";
import { QueryErrorResetBoundary } from "@tanstack/react-query";
import {
    AlertTriangleIcon,
    ArrowLeftIcon,
    CheckCircle2Icon,
    InfoIcon,
    PlugIcon,
    SaveIcon,
    XCircleIcon,
} from "lucide-react";
import { ErrorBoundary } from "react-error-boundary";
import { FormProvider, useForm } from "react-hook-form";
import { useFeatureFlags } from "src/app/(app)/settings/_components/context";
import { ConfirmModal } from "src/core/components/ui/confirm-modal";
import { extractRejectionMessage } from "src/core/utils/extract-error-message";
import { revalidateServerSidePath } from "src/core/utils/revalidate-server-side";

import { ByokAdvancedSettings } from "../_components/_modals/edit-key/_components/advanced-settings";
import { ByokBaseURLInput } from "../_components/_modals/edit-key/_components/baseurl-input";
import { ByokCustomHeadersInput } from "../_components/_modals/edit-key/_components/custom-headers-input";
import { ByokCredentialsInput } from "../_components/_modals/edit-key/_components/credentials-input";
import {
    ByokManualModelInput,
    ByokModelSelect,
} from "../_components/_modals/edit-key/_components/models";
import { ByokProviderSelect } from "../_components/_modals/edit-key/_components/provider";
import { ProviderDocLink } from "../_components/_modals/edit-key/_components/provider-doc-link";
import {
    createKeySchema,
    customHeadersRecordToRows,
    customHeadersRowsToPlainRecord,
    customHeadersRowsToSaveRecord,
    editKeySchema,
    type EditKeyForm,
} from "../_components/_modals/edit-key/_types";
import {
    providerHasCredentials,
    providerOwnsField,
    providerSettingDefaults,
    seedFieldsForPick,
    unownedStoredSettings,
} from "../_components/_modals/edit-key/credential-config";
import {
    buildByokBlob,
    credentialSettingsFromConfig,
    findReusableCredential,
    modelFieldsFromConfig,
    normalizeEndpoint,
} from "../_components/byok-write";
import { credentialSettingsOverride } from "../_components/credential-settings-override";
import { SuccessClaim } from "../_components/success-claim";
import { formatModelLabel } from "../_data/model-label";
import { isPlatformFundedProvider } from "../_data/platform-funded";
import { PROVIDER_LABELS } from "../_data/provider-labels";
import {
    KODUS_CREDITS_PATH,
    useKodusCreditBalance,
} from "../_hooks/use-kodus-credit-balance";
import type { BYOKConfig, BYOKConnectInput } from "../_types";
import { maskKey, visibleModelLabels } from "../_utils";

const ENDPOINT_NEEDS_KEY_MESSAGE =
    "No key is stored for this endpoint — paste its API key.";
const ENDPOINT_CHANGED_MESSAGE =
    "The stored key stays with its old endpoint — paste the API key for this one.";
// The field error under a key that the message above already explains.
const KEY_REQUIRED_MESSAGE = "Paste the API key for this endpoint.";

// Every provider label starts with a letter that sounds the way it reads.
const articleFor = (label: string): "a" | "an" =>
    /^[aeiou]/i.test(label) ? "an" : "a";

const confirmEnvOverride = (): Promise<boolean> =>
    new Promise((resolve) => {
        magicModal.show(() => (
            <ConfirmModal
                open
                title="Override env-based LLM configuration?"
                description="This will replace the LLM provider currently configured in your .env. Kodus will use the key and model you just entered instead."
                confirmText="Override env config"
                variant="primary-dark"
                onConfirm={() => {
                    resolve(true);
                    magicModal.hide();
                }}
                onCancel={() => {
                    resolve(false);
                    magicModal.hide();
                }}
            />
        ));
    });

export function ByokManualPageClient({
    existing,
    editModelId,
    presetProvider,
    presetCredentialId,
    llmConfigStatus,
}: {
    existing: BYOKConfig | null | undefined;
    editModelId?: string;
    presetProvider?: string;
    presetCredentialId?: string;
    llmConfigStatus: LLMConfigStatus | null;
}) {
    const router = useRouter();

    // Edit mode: a ?model=<id> pointing at a connected model pre-fills the form
    // and switches the save to an in-place edit-model write (the model keeps its
    // id + credential). Absent ⇒ ADD a new model, deduping the provider key.
    const editModel = editModelId
        ? existing?.models.find((m) => m.id === editModelId)
        : undefined;
    const editCredential = editModel
        ? existing?.credentials.find((c) => c.id === editModel.credentialId)
        : undefined;
    const isEditing = !!editModel && !!editCredential;
    // Kodus provider: the balance the model will draw from (shown in the
    // Billing card in place of a key field).
    const kodusCredits = useKodusCreditBalance();
    const { kodusProvider: kodusProviderFlag } = useFeatureFlags();
    const editSettings = (editCredential?.settings ?? {}) as Record<
        string,
        unknown
    >;

    // A model in use by Routing (default / fallback / a per-agent override) has
    // its identity frozen: swapping the model id here would silently repoint
    // Routing. We lock only the model field — tuning stays editable — and the
    // user removes it from Routing to change the model. Routing references the
    // model ENTRY id (BYOKModelConfig.id), which is exactly editModelId.
    const routing = existing?.routing ?? {};
    const modelInUse =
        isEditing &&
        editModelId != null &&
        (routing.defaultModelId === editModelId ||
            routing.fallbackModelId === editModelId ||
            Object.values(routing.taskOverrides ?? {}).includes(editModelId));

    // "Add a model" under one credential of a provider that has several
    // (?credential=). Ignored when it names a managed credential or disagrees
    // with ?provider=.
    const presetCred = presetCredentialId
        ? existing?.credentials.find(
              (c) =>
                  c.id === presetCredentialId &&
                  !c.managed &&
                  (!presetProvider || c.provider === presetProvider),
          )
        : undefined;
    // The provider is FIXED when we know it up front — editing a model, or an
    // "Add a model to <provider>" (?provider=). We lock it (no re-picking, no
    // "Select a provider" placeholder, no chance to mis-pick Anthropic-compatible
    // for e.g. Moonshot) and, if that provider already has a stored key, reuse it.
    const lockedProvider =
        editCredential?.provider ?? presetCred?.provider ?? presetProvider;
    // Whether the locked provider has any key to reuse. Two gateways of one
    // provider are two credentials, so this alone does not say WHICH key —
    // `targetCred` below does, once the endpoint is known.
    const lockedProviderCreds = (existing?.credentials ?? []).filter(
        (c) => !c.managed && c.provider === lockedProvider,
    );
    const providerHasStoredKey =
        !!lockedProvider && lockedProviderCreds.length > 0;
    // The credential an ADD opens on: the one named by ?credential=, else the
    // provider's only credential. With several and none named, none — the user
    // types the endpoint, and the key follows from it.
    const initialCred =
        !isEditing && lockedProvider
            ? (presetCred ??
              (lockedProviderCreds.length === 1
                  ? lockedProviderCreds[0]
                  : undefined))
            : undefined;
    // The endpoint that credential already points at — so ADDING a model to a
    // connected custom-endpoint provider shows the URL its models actually hit,
    // instead of a blank Base URL field.
    const storedSettings = (initialCred?.settings ?? {}) as Record<
        string,
        unknown
    >;
    const storedBaseURL =
        typeof storedSettings.baseURL === "string"
            ? storedSettings.baseURL
            : undefined;
    const lockedProviderLabel = lockedProvider
        ? (PROVIDER_LABELS[lockedProvider] ?? lockedProvider)
        : undefined;
    // Pre-fill (edit): the key is NEVER seeded into the editable field — the
    // credential's apiKey is a server mask; a blank form field keeps it.
    const existingConfig: BYOKConnectInput | null = isEditing
        ? {
              provider: editCredential!.provider,
              model: editModel!.model,
              apiKey: "",
              baseURL:
                  typeof editSettings.baseURL === "string"
                      ? editSettings.baseURL
                      : undefined,
              temperature: editModel!.temperature,
              maxInputTokens: editModel!.maxInputTokens,
              maxOutputTokens: editModel!.maxOutputTokens,
              maxConcurrentRequests: editModel!.maxConcurrentRequests,
              reasoningEffort: editModel!.reasoningEffort,
              reasoningConfigOverride: editModel!.reasoningConfigOverride,
              vertexLocation:
                  typeof editSettings.vertexLocation === "string"
                      ? editSettings.vertexLocation
                      : undefined,
              awsRegion:
                  typeof editSettings.awsRegion === "string"
                      ? editSettings.awsRegion
                      : undefined,
              // OpenRouter pinning is stored under credential settings like the
              // three above, and was the only pair this lift forgot. The form
              // default reads `existingConfig?.openrouterProviderOrder ?? null`,
              // so omitting it here did two things: Edit always opened with an
              // empty field however many times the user saved, and — because
              // the backend REPLACES credential settings with what the form
              // sends (only the aws* secrets are carried over) — the next save
              // wrote settings without the key and ERASED the stored pin. The
              // value could never survive its own edit dialog.
              openrouterProviderOrder: Array.isArray(
                  editSettings.openrouterProviderOrder,
              )
                  ? (editSettings.openrouterProviderOrder as string[])
                  : undefined,
              openrouterAllowFallbacks:
                  typeof editSettings.openrouterAllowFallbacks === "boolean"
                      ? editSettings.openrouterAllowFallbacks
                      : undefined,
          }
        : null;

    // Endpoint currently in effect for this provider: the edited model's, or the
    // stored credential's when adding a model to a connected one. Feeds BOTH the
    // pre-filled Base URL field and the "did the user change the endpoint?" check
    // (so pre-filling the stored URL never reads as a change and wrongly forces
    // the re-auth probe).
    const currentBaseURL = existingConfig?.baseURL ?? storedBaseURL;

    // The provider-scoped settings the CREDENTIAL actually holds, seeded off the
    // registry rather than hand-listed here.
    //
    // Both flows through this screen write back to the same credential: editing a
    // model, and adding a model to an already-connected provider. So both have to
    // OPEN with what that credential holds — the save re-sends the form, and the
    // server replaces `settings` with what it receives, so a field that opens
    // blank is a field the save deletes.
    const currentSettings = providerSettingDefaults(
        lockedProvider,
        isEditing ? editSettings : storedSettings,
    ) as Record<string, unknown>;

    // Models already enabled on this provider — hidden from the "Add model"
    // dropdown so it never offers a duplicate. The currently-edited model stays
    // visible (ByokModelSelect keeps the selected value regardless).
    // Set by picking a provider in the unlocked flow. Every other case derives
    // the key field from `keyIsStored` below.
    const [showKeyInput, setShowKeyInput] = useState(false);
    const [testState, setTestState] = useState<
        | { status: "idle" }
        | { status: "testing" }
        | {
              status: "success";
              latencyMs: number;
              warning?: string;
              verifiedBy?: "catalog" | "probe";
          }
        | { status: "error"; result: TestBYOKResult }
    >({ status: "idle" });
    const [isSaving, setIsSaving] = useState(false);

    const envIsActiveSource = llmConfigStatus?.source === "env";

    const form = useForm<EditKeyForm>({
        mode: "onChange",
        // A stored key (edit OR add-to-existing-provider) uses the edit schema,
        // which allows a blank key (keep the stored ciphertext). Only a brand-new
        // provider connection must require the key up front. An endpoint with no
        // stored key on an already-connected provider is caught in `runTest`.
        resolver: zodResolver(
            isEditing || providerHasStoredKey ? editKeySchema : createKeySchema,
        ) as any,
        defaultValues: {
            provider: existingConfig?.provider ?? lockedProvider,
            model: existingConfig?.model,
            baseURL: currentBaseURL,
            apiKey: "",
            temperature: existingConfig?.temperature ?? null,
            maxInputTokens: existingConfig?.maxInputTokens ?? null,
            maxConcurrentRequests:
                existingConfig?.maxConcurrentRequests ?? null,
            maxOutputTokens: existingConfig?.maxOutputTokens ?? null,
            reasoningEffort: existingConfig?.reasoningConfigOverride
                ? ("custom" as any)
                : (existingConfig?.reasoningEffort ?? null),
            reasoningConfigOverride:
                existingConfig?.reasoningConfigOverride ?? null,
            openrouterProviderOrder:
                (currentSettings.openrouterProviderOrder as string[]) ?? null,
            openrouterAllowFallbacks:
                (currentSettings.openrouterAllowFallbacks as boolean) ?? null,
            vertexLocation: (currentSettings.vertexLocation as string) ?? null,
            // Sensitive Bedrock creds are stored encrypted server-side and
            // returned masked, so we can't populate the inputs from
            // existingConfig — that would re-submit the masked value and
            // corrupt the stored secret. Leaving the fields empty mirrors
            // the apiKey pattern (line 106): empty in the form means
            // "keep existing", and the user only types when changing.
            awsBearerToken: null,
            awsAccessKeyId: null,
            awsSecretAccessKey: null,
            awsRegion: (currentSettings.awsRegion as string) ?? null,
            awsSessionToken: null,
            customHeaders: customHeadersRecordToRows(
                editSettings.customHeaders ?? storedSettings.customHeaders,
            ),
        },
    });

    const { isValid } = form.formState;
    const provider = form.watch("provider");

    // Fill the credential's settings into the form when the user picks its
    // provider, so every flow reaches the save knowing the same things.
    //
    // Hung off the SELECTION, not off the value changing. Picking a provider
    // runs `form.reset` in ByokProviderSelect, which blanks `baseURL` every
    // time — including when the same provider is chosen again, where the value
    // does not change and an effect keyed on it would never re-run. That gap
    // erased a stored base URL on the next save: the field read as deliberately
    // cleared because the form had been made authoritative over it.
    //
    // Seeding here means the reset and the refill are the same event.
    //
    // Three earlier revisions of this branch each tried to answer "what does an
    // empty settings field mean?" — and sending it erased the credential,
    // staying silent discarded what the user typed, and layering could not tell
    // a cleared field from an unshown one. The question only exists while the
    // fields are blank against a credential that holds values, so it is filling
    // them, not ruling on them, that settles it.
    // A SET, not the last pick: the rule is "filled once per provider", and a
    // single slot only says "same as last time". Pick OpenRouter, type a pin,
    // mis-click Bedrock, come back — the slot has forgotten OpenRouter was ever
    // seeded, so it refills from storage and the typed pin is gone. Correcting a
    // mis-click is the most likely way anyone reaches that sequence, which makes
    // it exactly the wrong moment to throw an edit away.
    const seededProvidersRef = useRef<Set<string>>(new Set());
    const seedProviderSettings = (pickedProvider?: string) => {
        // The picked value comes from the select itself. Reading it back out of
        // the form would make the seed depend on the reset having already
        // landed in RHF's store — a coupling with nothing holding it in place.
        const picked = pickedProvider ?? form.getValues("provider");
        if (!picked) return;

        const cred = (existing?.credentials ?? []).find(
            (c) => !c.managed && c.provider === picked,
        );
        const stored = (cred?.settings ?? {}) as Record<string, unknown>;

        // Which fields a pick refills is a rule of its own, and asymmetric —
        // see `seedFieldsForPick`. Keeping it out of the component is what lets
        // it be tested; both halves of it have already been a bug here.
        for (const [key, value] of Object.entries(
            seedFieldsForPick(
                picked,
                stored,
                seededProvidersRef.current.has(picked),
            ),
        )) {
            form.setValue(key as keyof EditKeyForm, value as never);
        }

        seededProvidersRef.current.add(picked);
    };
    const model = form.watch("model");
    // Private alpha: the Kodus form is reachable only for an org on the flag
    // (or one that already routes through Kodus) — whether Kodus came from
    // the URL (?provider=) or was picked in the form. Anyone else bounces to
    // the providers page: the API would refuse the save anyway, but the form
    // must not advertise what the org cannot use.
    const selectedProvider = form.watch("provider");
    // The provider the form will actually save: the selection, else the URL
    // preset. A non-entitled org never sees Kodus in the dropdown (the API
    // hides it), so this only bites a direct ?provider=kodus URL — and
    // switching that form to another provider lifts the bounce.
    const effectiveProvider = selectedProvider || presetProvider;
    const kodusFormAllowed =
        !isPlatformFundedProvider(effectiveProvider) ||
        kodusProviderFlag === true ||
        kodusCredits.usesKodusProvider;
    useEffect(() => {
        if (!kodusFormAllowed) router.replace("/byok");
    }, [kodusFormAllowed, router]);
    const apiKey = form.watch("apiKey");
    const watchedBaseURL = form.watch("baseURL");
    // Title label: derive from the id — so the header reads "Edit Kimi K2.6" /
    // "Edit Deepseek V4 Pro", never a raw id.
    const editLabel = existingConfig?.model
        ? (visibleModelLabels(existing).get(editModelId ?? "") ??
          formatModelLabel(existingConfig.model))
        : "";
    const awsBearerToken = form.watch("awsBearerToken");
    const awsAccessKeyId = form.watch("awsAccessKeyId");
    const awsSecretAccessKey = form.watch("awsSecretAccessKey");

    // The stored credential this add writes into and tests against, read from
    // the endpoint on screen — the same rule the save uses, so the key shown is
    // always the key the save will keep. A different endpoint is a different
    // credential with its own key.
    const targetCred = isEditing
        ? editCredential
        : lockedProvider
          ? findReusableCredential(existing?.credentials, {
                provider: lockedProvider,
                settings: { baseURL: watchedBaseURL },
            })
          : undefined;
    const keyIsStored = !!targetCred;
    // A connected provider, but no credential on this endpoint: its key has to
    // be pasted here.
    const endpointNeedsKey = !isEditing && providerHasStoredKey && !targetCred;
    // Repointing the edited model's credential: its stored key belongs to the
    // old endpoint, and the save refuses to carry it over.
    const endpointChanged =
        isEditing &&
        normalizeEndpoint(watchedBaseURL) !== normalizeEndpoint(currentBaseURL);
    // The stored key is the one in play: the key field is hidden, so anything
    // typed into it earlier (for another endpoint) must not be used.
    const usingStoredKey = keyIsStored && !endpointChanged && !showKeyInput;

    // Models already enabled on this credential — hidden from the "Add model"
    // dropdown so it never offers a duplicate. Another gateway of the same
    // provider may serve the same id, so the scope is the credential. The
    // currently-edited model stays visible (ByokModelSelect keeps the selected
    // value regardless).
    const configuredModelIds = targetCred
        ? (existing?.models ?? [])
              .filter((m) => m.credentialId === targetCred.id)
              .map((m) => m.model)
        : [];

    // Bedrock has no apiKey field; "creds entered" means either a bearer
    // token or the IAM access key + secret pair. Used to gate the "Test"
    // button — without this, the button stays disabled forever on Bedrock
    // because apiKey is always empty for that provider.
    const hasCredsForTest =
        // A stored key (edit, or add-to-existing-provider) is enough to save — the
        // save reuses it and the probe is skipped when no new key is typed. But an
        // edit that moves the endpoint needs that endpoint's key.
        (keyIsStored && !endpointChanged) ||
        providerHasCredentials({
            provider,
            apiKey,
            awsBearerToken,
            awsAccessKeyId,
            awsSecretAccessKey,
        });

    const resetTestOnChange = () => {
        if (testState.status !== "idle") setTestState({ status: "idle" });
    };

    const runTest = async (): Promise<TestBYOKResult | null> => {
        const valid = await form.trigger();
        if (!valid) return null;

        const data = form.getValues();

        // A key typed while the endpoint had none stored stops counting once the
        // endpoint lands on a stored credential: the field is hidden and the
        // save keeps that credential's key, so the test must use it too.
        const hasNewCredentials =
            !usingStoredKey && providerHasCredentials(data);
        if (endpointNeedsKey && !hasNewCredentials) {
            form.setError("apiKey", {
                type: "manual",
                message: KEY_REQUIRED_MESSAGE,
            });
            return null;
        }
        if (endpointChanged && !hasNewCredentials) {
            form.setError("apiKey", {
                type: "manual",
                message: KEY_REQUIRED_MESSAGE,
            });
            return null;
        }

        // If the user changed the base URL on an openai_compatible config
        // without re-entering credentials, we can't skip the test: the
        // backend's SSRF guard only runs inside the test-byok probe, and
        // the new URL could point at internal infra. Forcing the probe
        // makes the backend reject with "apiKey is required", which nudges
        // the user to paste credentials to authorize the URL change.
        const urlChanged =
            (data.provider === "openai_compatible" ||
                data.provider === "anthropic_compatible") &&
            (data.baseURL ?? undefined) !== currentBaseURL &&
            // An add that lands on a stored gateway tests it with its own
            // stored key; one that lands on no credential needs a typed key.
            (isEditing || !targetCred);

        const plainCustomHeaders = customHeadersRowsToPlainRecord(
            data.customHeaders,
        );
        const testCustomHeaders = keyIsStored
            ? customHeadersRowsToSaveRecord(data.customHeaders)
            : plainCustomHeaders;
        const hasNewCustomHeaders = !!plainCustomHeaders;

        if (!hasNewCredentials && !urlChanged && !hasNewCustomHeaders) {
            // No NEW key typed. If a key is already stored (edit, or adding a
            // model to a connected provider), run a REAL probe with it — the
            // server resolves the stored credential — instead of faking an "ok".
            // This is the pre-refactor behavior: Test always hits the provider.
            if (keyIsStored) {
                setTestState({ status: "testing" });
                try {
                    const result = await testBYOKModel({
                        provider: data.provider,
                        model: data.model,
                        credentialId: targetCred?.id,
                    });
                    setTestState(
                        result.ok
                            ? {
                                  status: "success",
                                  latencyMs: result.latencyMs,
                                  warning: result.warning,
                                  verifiedBy: result.verifiedBy,
                              }
                            : { status: "error", result },
                    );
                    return result;
                } catch (error) {
                    const result: TestBYOKResult = {
                        ok: false,
                        code: "unknown",
                        latencyMs: 0,
                        message:
                            extractRejectionMessage(error) ??
                            "Couldn't reach Kodus. Try again in a moment.",
                    };
                    setTestState({ status: "error", result });
                    return result;
                }
            }
            // Nothing typed and nothing stored — nothing to probe.
            return { ok: true, code: "ok", latencyMs: 0 };
        }

        setTestState({ status: "testing" });
        try {
            const result = await testBYOK({
                provider: data.provider,
                apiKey: data.apiKey,
                baseURL: data.baseURL ?? undefined,
                model: data.model,
                // Send the configured tuning so the server validates it against
                // the model's rules and exercises the real chat probe with it.
                // Same effort mapping as save: 'custom'/empty → omit (the custom
                // override isn't a plain effort); 'none' is a real "off" value.
                temperature: data.temperature ?? undefined,
                reasoningEffort:
                    data.reasoningEffort === "custom" || !data.reasoningEffort
                        ? undefined
                        : data.reasoningEffort,
                // Everything else the save will persist, so the probe runs the
                // slot being saved rather than a subset of it.
                reasoningConfigOverride:
                    data.reasoningEffort === "custom"
                        ? (data.reasoningConfigOverride ?? undefined)
                        : undefined,
                maxOutputTokens: data.maxOutputTokens ?? undefined,
                openrouterProviderOrder:
                    data.openrouterProviderOrder &&
                    data.openrouterProviderOrder.length > 0
                        ? data.openrouterProviderOrder
                        : undefined,
                openrouterAllowFallbacks:
                    typeof data.openrouterAllowFallbacks === "boolean"
                        ? data.openrouterAllowFallbacks
                        : undefined,
                vertexLocation: data.vertexLocation ?? undefined,
                awsBearerToken: data.awsBearerToken ?? undefined,
                awsAccessKeyId: data.awsAccessKeyId ?? undefined,
                awsSecretAccessKey: data.awsSecretAccessKey ?? undefined,
                awsRegion: data.awsRegion ?? undefined,
                awsSessionToken: data.awsSessionToken ?? undefined,
                customHeaders: testCustomHeaders,
                credentialId: targetCred?.id,
            });
            if (result.ok) {
                setTestState({
                    status: "success",
                    latencyMs: result.latencyMs,
                    warning: result.warning,
                    verifiedBy: result.verifiedBy,
                });
            } else {
                setTestState({ status: "error", result });
            }
            return result;
        } catch (error) {
            const result: TestBYOKResult = {
                ok: false,
                code: "unknown",
                latencyMs: 0,
                message:
                    extractRejectionMessage(error) ??
                    "Couldn't reach Kodus. Try again in a moment.",
            };
            setTestState({ status: "error", result });
            return result;
        }
    };

    const handleTestAndSave = form.handleSubmit(async (data) => {
        // Adding the first BYOK model overrides the env-based LLM; on edit the
        // config already wins, so no confirm is needed.
        if (envIsActiveSource && !isEditing) {
            const proceed = await confirmEnvOverride();
            if (!proceed) return;
        }

        const testResult = await runTest();
        if (!testResult?.ok) return;

        const effort = data.reasoningEffort;
        const newConfig: BYOKConnectInput = {
            provider: data.provider,
            model: data.model,
            apiKey: data.apiKey || undefined!,
            baseURL: data.baseURL || undefined,
            temperature: data.temperature ?? undefined,
            maxInputTokens: data.maxInputTokens ?? undefined,
            maxConcurrentRequests: data.maxConcurrentRequests ?? undefined,
            maxOutputTokens: data.maxOutputTokens ?? undefined,
            reasoningEffort:
                effort === "custom" || !effort ? undefined : effort,
            reasoningConfigOverride:
                effort === "custom"
                    ? (data.reasoningConfigOverride ?? undefined)
                    : undefined,
            // Provider-scoped credential/settings fields: include one ONLY when
            // the active provider owns it (per the credential-config registry), so
            // a value left in RHF state after switching providers never leaks into
            // another provider's credential. Which provider owns which field lives
            // in ONE place now, not scattered as `provider === "x"` checks here.
            openrouterProviderOrder:
                providerOwnsField(data.provider, "openrouterProviderOrder") &&
                data.openrouterProviderOrder &&
                data.openrouterProviderOrder.length > 0
                    ? data.openrouterProviderOrder
                    : undefined,
            openrouterAllowFallbacks:
                providerOwnsField(data.provider, "openrouterAllowFallbacks") &&
                typeof data.openrouterAllowFallbacks === "boolean"
                    ? data.openrouterAllowFallbacks
                    : undefined,
            vertexLocation:
                providerOwnsField(data.provider, "vertexLocation") &&
                data.vertexLocation?.trim()
                    ? data.vertexLocation.trim()
                    : undefined,
            awsBearerToken:
                providerOwnsField(data.provider, "awsBearerToken") &&
                data.awsBearerToken?.trim()
                    ? data.awsBearerToken.trim()
                    : undefined,
            awsAccessKeyId:
                providerOwnsField(data.provider, "awsAccessKeyId") &&
                data.awsAccessKeyId?.trim()
                    ? data.awsAccessKeyId.trim()
                    : undefined,
            awsSecretAccessKey:
                providerOwnsField(data.provider, "awsSecretAccessKey") &&
                data.awsSecretAccessKey?.trim()
                    ? data.awsSecretAccessKey.trim()
                    : undefined,
            awsRegion:
                providerOwnsField(data.provider, "awsRegion") &&
                data.awsRegion?.trim()
                    ? data.awsRegion.trim()
                    : undefined,
            awsSessionToken:
                providerOwnsField(data.provider, "awsSessionToken") &&
                data.awsSessionToken?.trim()
                    ? data.awsSessionToken.trim()
                    : undefined,
            customHeaders: customHeadersRowsToSaveRecord(data.customHeaders),
        };

        // Build the complete v2 blob (the ONLY accepted stored shape) by merging
        // into the existing config: edit the model in place, reuse a connected
        // provider's key, or connect a brand-new provider credential.
        const modelFields = modelFieldsFromConfig(newConfig);
        // Same provider is not the same credential when the org supplies the
        // endpoint: two `openai_compatible` gateways are two upstreams with
        // two keys. See `findReusableCredential`.
        const existingCred = findReusableCredential(existing?.credentials, {
            provider: newConfig.provider,
            settings: credentialSettingsFromConfig(newConfig),
        });

        // The credential this save actually writes to, resolved HERE rather than
        // at mount: in the unlocked flow the provider is chosen inside the form,
        // so mount-time state knows nothing about it.
        const targetSettings = (
            isEditing ? editSettings : (existingCred?.settings ?? {})
        ) as Record<string, unknown>;
        // Provider-scoped settings the form is speaking for. Keys no form owns
        // ride along, because the server replaces this object wholesale rather
        // than merging it.
        const nextCredentialSettings: Record<string, unknown> = {
            ...unownedStoredSettings(targetSettings),
            ...(credentialSettingsFromConfig(newConfig) ?? {}),
        };
        if (
            targetSettings.customHeaders &&
            nextCredentialSettings.customHeaders === undefined
        ) {
            nextCredentialSettings.customHeaders = null;
        }
        const credentialSettings = credentialSettingsOverride({
            // Authoritative exactly when the fields were filled from the
            // credential: at mount for a known provider, or by
            // `seedProviderSettings` when the user picked one. Every path that
            // can reach this save does one of those — a provider can only be
            // set by the select, and the select seeds — so the additive branch
            // below is a floor, not a flow.
            seeded:
                isEditing ||
                !!lockedProvider ||
                seededProvidersRef.current.has(newConfig.provider),
            storedSettings: targetSettings,
            formSettings: nextCredentialSettings,
        });
        // A key typed for the credential being written. Hidden while the
        // stored key is in play, so anything left in the field then is stale.
        const typedApiKey = usingStoredKey ? undefined : newConfig.apiKey;
        const blob: BYOKConfig =
            isEditing && editModel
                ? buildByokBlob(existing, {
                      kind: "edit-model",
                      modelId: editModel.id,
                      model: modelFields,
                      apiKey: typedApiKey,
                      credentialSettings,
                  })
                : existingCred
                  ? buildByokBlob(existing, {
                        kind: "add-existing-provider",
                        credentialId: existingCred.id,
                        model: modelFields,
                        apiKey: typedApiKey,
                        credentialSettings,
                    })
                  : buildByokBlob(existing, {
                        kind: "add-new-provider",
                        newCredential: {
                            provider: newConfig.provider,
                            // Bedrock carries its secret in settings (aws*), so
                            // apiKey may be empty; "" keeps the encrypt/keep path.
                            apiKey: newConfig.apiKey ?? "",
                            settings: credentialSettingsFromConfig(newConfig),
                        },
                        model: modelFields,
                    });

        setIsSaving(true);
        try {
            await createOrUpdateOrganizationParameter(
                OrganizationParametersConfigKey.BYOK_CONFIG,
                blob,
            );
            toast({
                variant: "success",
                title: `${newConfig.model} ${isEditing ? "updated" : "saved"}`,
            });
            await revalidateServerSidePath("/byok");
            // A Kodus model lands on its card: the wallet strip is where the
            // org funds it (an unfunded balance blocks the first review).
            router.push(
                isPlatformFundedProvider(newConfig.provider)
                    ? "/byok#kodus"
                    : "/byok",
            );
        } catch (error) {
            toast({
                variant: "danger",
                title: `Couldn't save ${newConfig.model}`,
                description:
                    extractRejectionMessage(error) ??
                    "Something went wrong. Check the model and try again.",
            });
        } finally {
            setIsSaving(false);
        }
    });

    const testing = testState.status === "testing";

    // A direct ?provider=kodus URL on a non-entitled org bounces back to the
    // list. Show the page's own skeleton for that frame rather than a blank
    // white screen while the redirect lands.
    if (!kodusFormAllowed) return <AiProvidersPageSkeleton />;

    return (
        <Page.Root>
            <Page.Header>
                <Page.TitleContainer>
                    <div className="flex items-center gap-3">
                        <Link href="/byok">
                            <Button
                                size="icon-xs"
                                variant="cancel"
                                aria-label="Back to providers">
                                <ArrowLeftIcon />
                            </Button>
                        </Link>
                        <Page.Title className="text-balance">
                            {isEditing
                                ? `Edit ${editLabel}`
                                : lockedProviderLabel
                                  ? `Add ${articleFor(lockedProviderLabel)} ${lockedProviderLabel} model`
                                  : "Configure a model manually"}
                        </Page.Title>
                    </div>
                    <Page.Description className="text-pretty">
                        {isEditing
                            ? "Update this model's endpoint or tuning. Leave the key blank to keep the stored one."
                            : isPlatformFundedProvider(lockedProvider)
                              ? "Pick a model. Usage is billed to your Kodus credits at the provider's list price — no API key needed."
                              : lockedProviderLabel
                                ? `Type the model ID to enable${keyIsStored ? " — your key is already stored." : "."}`
                                : "Pick any provider and model. Use this if your model isn't in the recommended list, or if you need a custom endpoint."}
                    </Page.Description>
                </Page.TitleContainer>
            </Page.Header>

            <Page.Content>
                {envIsActiveSource && !isEditing && (
                    <Alert variant="info">
                        <InfoIcon />
                        <AlertDescription className="text-pretty">
                            Kodus is currently using an LLM from environment
                            variables. Saving here will override it.
                        </AlertDescription>
                    </Alert>
                )}

                <FormProvider {...form}>
                    {/* API key FIRST — the provider (in the title) is fixed, and a
                        provider's model list can only be fetched with the key, so
                        credentials lead, then the model. */}
                    {provider?.trim().length > 0 &&
                        (isPlatformFundedProvider(provider) ? (
                            // Kodus as the provider: nothing to paste. Kodus
                            // routes the model over its own upstream accounts
                            // and bills the org's credits at the catalog's
                            // list price — say so where the key field would be.
                            <Card color="lv1">
                                <CardHeader>
                                    <h3 className="text-text-primary text-sm font-semibold text-balance">
                                        Billing
                                    </h3>
                                </CardHeader>
                                <CardContent className="flex flex-col gap-2">
                                    <p className="text-text-secondary text-sm text-pretty">
                                        No API key needed. Kodus runs this model
                                        on its own provider accounts and bills
                                        your Kodus credits at the list price
                                        shown next to each model.
                                    </p>
                                    <p className="text-text-primary text-sm tabular-nums">
                                        Balance:{" "}
                                        {typeof kodusCredits.balanceUsd ===
                                        "number"
                                            ? formatUsd(kodusCredits.balanceUsd)
                                            : "—"}
                                        {kodusCredits.exhausted && " · used up"}
                                        {" · "}
                                        <Link
                                            href={KODUS_CREDITS_PATH}
                                            className="text-primary-light font-medium">
                                            {kodusCredits.exhausted ||
                                            kodusCredits.low
                                                ? "Top up"
                                                : "Manage credits"}
                                        </Link>
                                    </p>
                                    <p className="text-text-tertiary text-xs text-pretty">
                                        Prompt caching, retries and routing are
                                        handled natively per provider — the same
                                        transport as using your own key.
                                    </p>
                                </CardContent>
                            </Card>
                        ) : (
                            <Card color="lv1">
                                <CardHeader>
                                    <h3 className="text-text-primary text-sm font-semibold text-balance">
                                        API key
                                    </h3>
                                </CardHeader>
                                <CardContent className="flex flex-col gap-4">
                                    {/* Show the key field when the user opened it OR the
                                    endpoint has no stored key. Derived (not sticky
                                    state) so returning to the stored endpoint
                                    restores the "using stored key" view. */}
                                    {!usingStoredKey ? (
                                        <ErrorBoundary
                                            resetKeys={[provider, model]}
                                            fallbackRender={() => null}>
                                            {endpointNeedsKey && (
                                                <p className="text-text-secondary mb-1 text-xs text-pretty">
                                                    {ENDPOINT_NEEDS_KEY_MESSAGE}
                                                </p>
                                            )}
                                            {endpointChanged && (
                                                <p className="text-warning border-warning/30 bg-warning/10 mb-1 rounded-md border px-3 py-2 text-xs">
                                                    {ENDPOINT_CHANGED_MESSAGE}
                                                </p>
                                            )}
                                            <Suspense fallback={null}>
                                                <ByokCredentialsInput />
                                            </Suspense>
                                        </ErrorBoundary>
                                    ) : (
                                        <FormControl.Root>
                                            <FormControl.Label>
                                                Key
                                            </FormControl.Label>
                                            <span className="text-text-secondary font-mono text-sm">
                                                {maskKey(targetCred?.apiKey)}
                                            </span>
                                            {/* The key is provider-level — changing it
                                            belongs to "Edit provider", not to
                                            adding/editing a model that reuses it. */}
                                            <FormControl.Helper>
                                                Using your stored key. Change it
                                                in{" "}
                                                <strong>Edit provider</strong>.
                                            </FormControl.Helper>
                                            {/* Provider-owned docs link (grab a key /
                                            find model ids) — present here too, not
                                            only on the key-entry path. */}
                                            <Suspense fallback={null}>
                                                <ProviderDocLink
                                                    provider={lockedProvider}
                                                />
                                            </Suspense>
                                        </FormControl.Root>
                                    )}
                                </CardContent>
                            </Card>
                        ))}

                    <QueryErrorResetBoundary>
                        {({ reset }) => (
                            <Card color="lv1">
                                <CardHeader>
                                    <h3 className="text-text-primary text-sm font-semibold text-balance">
                                        Model
                                    </h3>
                                </CardHeader>

                                <CardContent className="flex flex-col gap-5">
                                    {lockedProvider ? null : (
                                        <ErrorBoundary
                                            onReset={reset}
                                            fallbackRender={({
                                                resetErrorBoundary,
                                            }) => (
                                                <Alert
                                                    variant="danger"
                                                    className="flex items-start justify-between gap-6">
                                                    <span className="text-sm">
                                                        There was an error when
                                                        loading providers.
                                                        Please, try again later.
                                                    </span>
                                                    <Button
                                                        variant="tertiary"
                                                        size="xs"
                                                        onClick={() =>
                                                            resetErrorBoundary()
                                                        }>
                                                        Try again
                                                    </Button>
                                                </Alert>
                                            )}>
                                            <Suspense
                                                fallback={
                                                    <FormControl.Root>
                                                        <FormControl.Label>
                                                            Provider
                                                        </FormControl.Label>
                                                        <FormControl.Input>
                                                            <Skeleton className="h-10" />
                                                        </FormControl.Input>
                                                    </FormControl.Root>
                                                }>
                                                <ByokProviderSelect
                                                    onProviderChange={(
                                                        picked,
                                                    ) => {
                                                        setShowKeyInput(true);
                                                        // Runs after the
                                                        // select's reset, so
                                                        // the refill is the
                                                        // last word.
                                                        seedProviderSettings(
                                                            picked,
                                                        );
                                                    }}
                                                />
                                            </Suspense>
                                        </ErrorBoundary>
                                    )}

                                    {provider && (
                                        <ErrorBoundary
                                            onReset={reset}
                                            resetKeys={[provider]}
                                            fallbackRender={() => null}>
                                            <Suspense fallback={null}>
                                                <ByokBaseURLInput />
                                                <ByokCustomHeadersInput />
                                            </Suspense>
                                        </ErrorBoundary>
                                    )}

                                    {provider && (
                                        <ErrorBoundary
                                            onReset={reset}
                                            resetKeys={[provider]}
                                            fallbackRender={({
                                                resetErrorBoundary,
                                            }) => (
                                                <ModelManualFallback
                                                    onRetry={resetErrorBoundary}
                                                />
                                            )}>
                                            <Suspense
                                                fallback={
                                                    <FormControl.Root>
                                                        <FormControl.Label>
                                                            Model
                                                        </FormControl.Label>
                                                        <FormControl.Input>
                                                            <Skeleton className="h-10" />
                                                        </FormControl.Input>
                                                    </FormControl.Root>
                                                }>
                                                <ByokModelSelect
                                                    excludeIds={
                                                        configuredModelIds
                                                    }
                                                    credentialStored={
                                                        keyIsStored
                                                    }
                                                    credentialId={
                                                        usingStoredKey
                                                            ? targetCred?.id
                                                            : undefined
                                                    }
                                                    lockedInUse={modelInUse}
                                                    lockedLabel={editLabel}
                                                />
                                            </Suspense>
                                        </ErrorBoundary>
                                    )}
                                </CardContent>
                            </Card>
                        )}
                    </QueryErrorResetBoundary>

                    {provider?.trim().length > 0 && (
                        <Card color="lv1">
                            <CardHeader>
                                <h3 className="text-text-primary text-sm font-semibold text-balance">
                                    Advanced (optional)
                                </h3>
                            </CardHeader>
                            <CardContent>
                                <ByokAdvancedSettings />
                            </CardContent>
                        </Card>
                    )}

                    <TestResultBanner state={testState} />

                    <div
                        className="flex flex-wrap items-center justify-end gap-2"
                        onClickCapture={resetTestOnChange}>
                        <Link href="/byok">
                            <Button type="button" size="md" variant="cancel">
                                Cancel
                            </Button>
                        </Link>
                        <Button
                            type="button"
                            size="md"
                            variant="helper"
                            leftIcon={<PlugIcon />}
                            loading={testing}
                            disabled={
                                !isValid ||
                                !hasCredsForTest ||
                                isSaving ||
                                !model?.trim()
                            }
                            onClick={() => {
                                void runTest();
                            }}>
                            Test
                        </Button>
                        <Button
                            type="button"
                            size="md"
                            variant="primary"
                            leftIcon={<SaveIcon />}
                            loading={testing || isSaving}
                            disabled={!isValid || !model?.trim()}
                            onClick={() => {
                                void handleTestAndSave();
                            }}>
                            Test &amp; save
                        </Button>
                    </div>
                </FormProvider>
            </Page.Content>
        </Page.Root>
    );
}

function ModelManualFallback({ onRetry }: { onRetry: () => void }) {
    return (
        <div className="flex flex-col gap-2">
            <ByokManualModelInput />
            <p className="text-text-tertiary text-xs text-pretty">
                Model list isn't available for this provider right now — type
                the exact model ID above.{" "}
                <button
                    type="button"
                    onClick={onRetry}
                    className="text-primary-light hover:underline">
                    Retry loading the list
                </button>
                .
            </p>
        </div>
    );
}

function TestResultBanner({
    state,
}: {
    state:
        | { status: "idle" }
        | { status: "testing" }
        | {
              status: "success";
              latencyMs: number;
              warning?: string;
              verifiedBy?: "catalog" | "probe";
          }
        | { status: "error"; result: TestBYOKResult };
}) {
    if (state.status === "idle" || state.status === "testing") return null;

    if (state.status === "success") {
        // A pass with a warning is still a pass — the credential and the model
        // work, and the config must stay savable. What it is NOT is silent: the
        // provider ignored part of what the user pasted, and this banner used to
        // say "Connection OK" and nothing else while that happened.
        if (state.warning) {
            return (
                <Alert variant="warning">
                    <AlertTriangleIcon />
                    <AlertDescription className="flex flex-col gap-1 text-pretty">
                        <span>
                            <SuccessClaim
                                latencyMs={state.latencyMs}
                                verifiedBy={state.verifiedBy}
                            />
                        </span>
                        <span>{state.warning}</span>
                    </AlertDescription>
                </Alert>
            );
        }
        return (
            <Alert variant="success">
                <CheckCircle2Icon />
                <AlertDescription className="text-pretty">
                    <SuccessClaim
                        latencyMs={state.latencyMs}
                        verifiedBy={state.verifiedBy}
                    />
                </AlertDescription>
            </Alert>
        );
    }

    const { result } = state;
    const headline = (() => {
        switch (result.code) {
            case "auth":
                return "Invalid API key";
            case "not_found":
                return "Endpoint not found";
            case "bad_request":
                return "Request rejected by provider";
            case "payment":
                return "Insufficient balance or inactive billing";
            case "rate_limit":
                return "Rate limited";
            case "server_error":
                return "Provider is having issues";
            case "network":
                return "Couldn't reach the provider";
            default:
                return "Connection failed";
        }
    })();

    return (
        <Alert variant="danger">
            <XCircleIcon />
            <AlertDescription className="flex flex-col gap-2 text-pretty">
                <span className="text-text-primary font-semibold">
                    {headline}
                    {result.httpStatus ? (
                        <span className="text-text-secondary ml-2 font-normal tabular-nums">
                            · HTTP {result.httpStatus}
                        </span>
                    ) : null}
                </span>
                {result.message && <span>{result.message}</span>}
                {result.providerMessage && (
                    <span className="bg-card-lv2 text-text-secondary block rounded-md px-2.5 py-1.5 font-mono text-xs break-words">
                        <span className="text-text-tertiary mr-1">
                            Provider said:
                        </span>
                        {result.providerMessage}
                    </span>
                )}
            </AlertDescription>
        </Alert>
    );
}
