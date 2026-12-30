import { BYOKProvider } from '@libs/llm/model-providers';
import {
    CustomHeaderValidationError,
    mergeCustomHeaders,
    resolveCustomHeaders,
    validateCustomHeaders,
} from '@libs/llm/custom-headers';
import { REGISTRY } from '@libs/llm/providers';
import type { CatalogModel } from '@libs/llm/providers/kernel/types';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { ProviderService } from '@libs/core/infrastructure/services/providers/provider.service';
import { createLogger } from '@libs/core/log/logger';
import {
    KODUS_PROVIDER_GATE_TOKEN,
    KODUS_PROVIDER_NOT_ENABLED_MESSAGE,
    KodusProviderGate,
} from '@libs/core/infrastructure/services/providers/kodus-provider-gate.service';
import { isPlatformFundedProvider } from '@libs/llm/platform-funded-provider';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import {
    BadRequestException,
    Inject,
    Injectable,
    Optional,
} from '@nestjs/common';
import axios from 'axios';

import { resolveByokSlot } from './byok-credentials.util';
import {
    addressRefusal,
    gatewayLookup,
    urlPort,
} from '@libs/llm/gateway-address-guard';
import { assertSafeOpenAICompatibleUrl } from './test-byok-connection.use-case';

/** The socket's lookup for a listing on a user endpoint: the same policy the
 *  save-time guard applied to this host and port, judged on what the socket
 *  resolves now. */
function listingLookup(url: string) {
    const parsed = new URL(url);
    return gatewayLookup(
        undefined,
        addressRefusal(parsed.hostname, urlPort(parsed)),
    );
}

export interface ModelResponse {
    provider: BYOKProvider;
    models: CatalogModel[];
    /**
     * Whether producing this list actually USED the organization's credential.
     *
     * A live listing authenticates, so its result is evidence the key works. A
     * static catalog is never fetched, and a curated fallback is served exactly
     * when the live call could not run — neither says anything about the key.
     *
     * Callers that treat "the model is listed" as "the credential is good" need
     * this to tell those apart: without it, a hard-coded array vouches for a
     * dead key, and a screen gated on that verdict will persist it.
     */
    exercisedCredential: boolean;
}

/**
 * Lists the models available for a BYOK provider — registry-driven. Each
 * provider module declares HOW to enumerate its models via a pure `modelListing`
 * descriptor (a static catalog, or a `/models` URL + headers + parse); this
 * use-case owns only the cross-cutting concerns the descriptor stays free of:
 * credential resolution, the SSRF gate, and the HTTP call.
 */
@Injectable()
export class GetModelsByProviderUseCase {
    private readonly logger = createLogger(GetModelsByProviderUseCase.name);

    constructor(
        private readonly providerService: ProviderService,
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,
        @Optional()
        @Inject(KODUS_PROVIDER_GATE_TOKEN)
        private readonly kodusGate?: KodusProviderGate,
    ) {}

    async execute(
        provider: string,
        organizationAndTeamData?: OrganizationAndTeamData,
        // A just-typed, UNSAVED credential from the connect form. Takes precedence
        // over the org's saved slot and env keys so the picker can live-list the
        // real models before the credential is persisted. When an apiKey is
        // supplied here, the http path is STRICT — a failed live call surfaces the
        // error instead of degrading to the curated placeholder (the user asked
        // for the real list, not a stand-in).
        //
        // awsBearerToken/awsRegion are Bedrock's equivalent of `apiKey` — Bedrock
        // never authenticates with a plain apiKey (see below), so a just-typed
        // bearer token needs its own field to reach the live call before save.
        // awsAccessKeyId/awsSecretAccessKey (IAM/SigV4) are deliberately NOT
        // candidate fields: SigV4 needs request signing, not a static header, so
        // an IAM-only connect can't be live-listed pre-save — it degrades to the
        // curated fallback below, same as it always has.
        candidate?: {
            apiKey?: string;
            baseURL?: string;
            awsBearerToken?: string;
            awsRegion?: string;
            customHeaders?: Record<string, string>;
        },
        // The saved credential to list with when the provider has several (two
        // OpenAI-compatible gateways). Omitted → the provider's only one.
        credentialId?: string,
    ): Promise<ModelResponse> {
        if (!this.providerService.isProviderSupported(provider)) {
            throw new BadRequestException(`Unsupported provider: ${provider}`);
        }
        // Private alpha: the Kodus catalog is not listed for an org outside it.
        if (
            isPlatformFundedProvider(provider) &&
            !(await this.kodusGate?.isEnabledFor(
                organizationAndTeamData?.organizationId,
            ))
        ) {
            this.logger.warn({
                message:
                    'Refused to list the Kodus catalog: org outside the private alpha',
                context: GetModelsByProviderUseCase.name,
                metadata: {
                    organizationId: organizationAndTeamData?.organizationId,
                    provider,
                },
            });
            throw new BadRequestException(KODUS_PROVIDER_NOT_ENABLED_MESSAGE);
        }

        const byokProvider = provider as BYOKProvider;
        const candidateKey = candidate?.apiKey?.trim() || undefined;
        const candidateBaseURL = candidate?.baseURL?.trim() || undefined;
        // Scoped to Bedrock: these fields mean nothing to any other provider's
        // listing (only bedrock/listing.ts reads awsBearerToken/awsRegion), so a
        // caller sending them alongside a different `provider` must not affect
        // that provider's strict/lenient fallback gate below.
        const isBedrockCandidate = byokProvider === BYOKProvider.AMAZON_BEDROCK;
        const candidateAwsBearerToken = isBedrockCandidate
            ? candidate?.awsBearerToken?.trim() || undefined
            : undefined;
        const candidateAwsRegion = isBedrockCandidate
            ? candidate?.awsRegion?.trim() || undefined
            : undefined;
        // A candidate CREDENTIAL makes this a "the user is actively trying
        // THIS credential" request — strict-mode gate for both catch branches
        // below. Region is deliberately NOT included: the connect form seeds
        // `awsRegion` from the saved credential on every edit of an existing
        // Bedrock config (page.client.tsx), so it rides along on essentially
        // every request regardless of whether the user typed a new one.
        // Counting it here would flip the saved-credential (edit form) path to
        // strict on ANY edit — a lapsed saved bearer token or a transient AWS
        // hiccup would 400 a user editing an unrelated field (e.g.
        // temperature) instead of degrading to the curated catalog like every
        // other saved-credential path does.
        const hasCandidateCredential =
            !!candidateKey || !!candidateAwsBearerToken;

        let candidateCustomHeaders: Record<string, string> | undefined;
        if (candidate?.customHeaders !== undefined) {
            try {
                const validated = validateCustomHeaders(
                    candidate.customHeaders,
                );
                candidateCustomHeaders =
                    Object.keys(validated).length > 0 ? validated : undefined;
            } catch (err) {
                if (err instanceof CustomHeaderValidationError) {
                    throw new BadRequestException(err.message);
                }
                throw err;
            }
        }

        const providerModule = REGISTRY.has(provider)
            ? REGISTRY.get(provider)
            : null;
        const listing = providerModule?.modelListing?.(provider) ?? null;

        if (!listing || listing.kind === 'manual') {
            // A brand with a `manual` listing and no live `/models` call (e.g.
            // Z.ai/GLM over the Anthropic protocol) can't be enumerated — the user
            // types the model id manually.
            throw new BadRequestException(
                `Model listing is not available for ${provider} — enter the model ID manually.`,
            );
        }

        if (listing.kind === 'static') {
            // Never fetched — a hand-maintained list that proves nothing about
            // the credential.
            return {
                provider: byokProvider,
                models: listing.models,
                exercisedCredential: false,
            };
        }

        // Prefer the org's OWN saved BYOK credentials so the catalog reflects the
        // user's actual endpoint/key (e.g. an openai_compatible proxy like
        // Moonshot) rather than Kodus' bundled env keys. Falls back to the
        // descriptor's env vars when no saved slot matches (e.g. setup wizard).
        const creds = await resolveByokSlot(
            this.organizationParametersService,
            byokProvider,
            organizationAndTeamData,
            credentialId,
        );

        // Amazon Bedrock authenticates the list call with a bearer token + region
        // (never an apiKey). A just-typed candidate wins over the saved slot, same
        // precedence as apiKey above, so a fresh connect can list live too.
        const awsBearerToken = candidateAwsBearerToken ?? creds?.awsBearerToken;
        const awsRegion = candidateAwsRegion ?? creds?.awsRegion;
        const envBaseURL = listing.baseURLEnv
            ? process.env[listing.baseURLEnv] || undefined
            : undefined;
        const baseURL =
            candidateBaseURL ??
            creds?.baseURL ??
            envBaseURL ??
            listing.defaultBaseURL;

        // A key only ever goes to the host it belongs to. The baseURL can come
        // from the request or from an org-edited setting, so a key from anywhere
        // else — the org's saved credential for another endpoint, or Kodus' own
        // env key — is sent only when the listing call would land on that key's
        // own host. A listing with a fixed URL (native OpenAI) always matches.
        const listingOrigin = (base: string | undefined) => {
            try {
                return new URL(
                    listing.url({
                        apiKey: undefined,
                        baseURL: base,
                        awsBearerToken,
                        awsRegion,
                    }),
                ).origin;
            } catch {
                return undefined;
            }
        };
        const targetOrigin = listingOrigin(baseURL);
        const goesToOwnHost = (keyBaseURL: string | undefined) =>
            targetOrigin !== undefined &&
            listingOrigin(keyBaseURL) === targetOrigin;

        // A just-typed connect-form key wins over the saved slot and env keys, so
        // the picker lists the models THAT key can actually reach before it's saved.
        const apiKey =
            candidateKey ??
            (creds?.apiKey &&
            goesToOwnHost(creds.baseURL ?? listing.defaultBaseURL)
                ? creds.apiKey
                : undefined) ??
            (listing.apiKeyEnv &&
            goesToOwnHost(envBaseURL ?? listing.defaultBaseURL)
                ? process.env[listing.apiKeyEnv]
                : undefined);

        // The stand-in when the live call can't run: the http listing's own
        // fallbackModels (e.g. Bedrock's curated profiles), if the listing declares
        // any. No catalog fallback — a brand with no declared fallback surfaces the
        // failure and the user types the model id.
        const listingFallback = (): ModelResponse | null => {
            if (listing.fallbackModels?.length) {
                // Reached only when the live listing could not run, so the
                // credential was never exercised.
                return {
                    provider: byokProvider,
                    models: listing.fallbackModels,
                    exercisedCredential: false,
                };
            }
            return null;
        };

        // No usable creds yet (no api key AND no bearer token) — a NEW connect
        // where nothing resolves. The live call would 401, so fall back to the
        // curated list; the live list takes over once creds are supplied. Skipped
        // when the caller passed a candidate key (strict live).
        if (!apiKey && !awsBearerToken) {
            const fb = listingFallback();
            if (fb) return fb;
        }

        if (listing.requiresBaseURL && !baseURL) {
            throw new BadRequestException(
                `baseURL is required for ${provider}.`,
            );
        }
        // A listing lands somewhere other than its own default when the base URL
        // came from the user: a custom endpoint, or a native provider pointed at
        // the org's proxy (native OpenAI, #2150). A fixed-URL listing that
        // ignores the stored base URL never does.
        const targetsUserEndpoint =
            !!baseURL &&
            (listing.requiresBaseURL ||
                targetOrigin !== listingOrigin(listing.defaultBaseURL));
        if (targetsUserEndpoint) {
            // SSRF guard: a stored baseURL is user-controlled, so reject
            // private/reserved IPs, the cloud metadata endpoint, and non-https
            // before the request — the same guard the connection probe uses.
            await assertSafeOpenAICompatibleUrl(baseURL);
        }

        try {
            const listingUrl = listing.url({
                apiKey,
                baseURL,
                awsBearerToken,
                awsRegion,
            });
            const effectiveCustomHeaders = targetsUserEndpoint
                ? resolveCustomHeaders(
                      candidateCustomHeaders ??
                          (creds?.customHeaders &&
                          goesToOwnHost(creds.baseURL ?? listing.defaultBaseURL)
                              ? creds.customHeaders
                              : undefined),
                      {
                          model: '',
                          baseURL,
                          byokModelId: creds?.byokModelId,
                          credentialId: credentialId ?? creds?.credentialId,
                      },
                  )
                : undefined;
            const headers =
                mergeCustomHeaders(
                    listing.headers({
                        apiKey,
                        baseURL,
                        awsBearerToken,
                        awsRegion,
                        customHeaders: effectiveCustomHeaders,
                    }),
                    effectiveCustomHeaders,
                ) ?? {};
            const response = await axios.get(listingUrl, {
                headers,
                // A user-supplied endpoint: never follow redirects (a public URL
                // could 302 onto a private IP / metadata endpoint past the guard),
                // and judge the address again when the socket resolves it, since
                // the guard above saw only what the host answered a moment ago.
                ...(targetsUserEndpoint
                    ? {
                          maxRedirects: 0,
                          lookup: listingLookup(listingUrl) as any,
                      }
                    : {}),
                ...(listing.timeoutMs ? { timeout: listing.timeoutMs } : {}),
            });

            // The live call authenticated, so this list IS evidence about the key.
            return {
                provider: byokProvider,
                models: listing.parse(response.data),
                exercisedCredential: true,
            };
        } catch (error) {
            // Live fetch failed (bad/expired key, provider down, parse error).
            // STRICT when the caller supplied a candidate credential (apiKey OR,
            // for Bedrock, a bearer token): the user is trying that specific
            // credential, so surface the failure (→ the UI's "type the model id"
            // fallback) rather than masking a bad key behind the curated list.
            // Only the keyless/saved path degrades to the curated catalog.
            const failure = {
                organizationId: organizationAndTeamData?.organizationId,
                provider,
                host: targetOrigin,
                userEndpoint: targetsUserEndpoint,
                status: axios.isAxiosError(error)
                    ? error.response?.status
                    : undefined,
            };
            if (!hasCandidateCredential) {
                const fb = listingFallback();
                if (fb) {
                    // Degrading to the curated list is otherwise invisible — the
                    // picker just shows a static set and the user reads it as
                    // "live". Log WHY so an expired/invalid saved credential (e.g.
                    // a lapsed Bedrock bearer token → 403 "Bearer Token has
                    // expired") is diagnosable instead of silent.
                    this.logger.warn({
                        message: `Live model listing for ${provider} failed; served curated fallback`,
                        context: GetModelsByProviderUseCase.name,
                        error: error as Error,
                        metadata: failure,
                    });
                    return fb;
                }
            }
            this.logger.warn({
                message: `Live model listing for ${provider} failed`,
                context: GetModelsByProviderUseCase.name,
                error: error as Error,
                metadata: failure,
            });
            throw new BadRequestException(
                `Error fetching ${provider} models: ${(error as Error).message}`,
            );
        }
    }
}
