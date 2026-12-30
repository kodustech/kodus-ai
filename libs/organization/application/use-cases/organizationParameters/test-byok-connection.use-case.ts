import {
    describeBaseUrlProblem,
    describeProtocolMismatch,
    suggestApiVersion,
} from '@libs/llm/base-url-hygiene';
import { assertVertexServiceAccountKey } from '@libs/llm/providers/vertex/credential-type';
import { BYOKProvider } from '@libs/llm/model-providers';
import { isPlatformFundedProvider } from '@libs/llm/platform-funded-provider';
import { REGISTRY } from '@libs/llm/providers';
import { probeSlotCall } from '@libs/llm/probe-slot-call';
import {
    describeDroppedEffort,
    describeUnreachedKeys,
} from '@libs/llm/override-reachability';
import { LLM_ERROR_TAG, LLM_SUCCESS_TAG } from '@libs/llm/log-tags';
import { classifyLLMError, LlmErrorCategory } from '@libs/llm/error-classifier';
import {
    addressRefusal,
    ALLOWED_PRIVATE_HOSTS_ENV,
    ipLiteral,
    isAllowedPrivateHostName,
    isMetadataAddress,
    urlPort,
} from '@libs/llm/gateway-address-guard';
import { environment } from '@libs/ee/configs/environment';
import type { NormalizedModel } from '@libs/llm/byok-config';
import {
    CustomHeaderValidationError,
    validateCustomHeaders,
} from '@libs/llm/custom-headers';
import { encrypt } from '@libs/common/utils/crypto';
import { validateModelTuning } from '@libs/llm/validate-model-tuning';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import { resolveByokSlot } from './byok-credentials.util';
import {
    KODUS_PROVIDER_GATE_TOKEN,
    KODUS_PROVIDER_NOT_ENABLED_MESSAGE,
    KodusProviderGate,
} from '@libs/core/infrastructure/services/providers/kodus-provider-gate.service';
import { ProviderService } from '@libs/core/infrastructure/services/providers/provider.service';
import { createLogger } from '@libs/core/log/logger';
import {
    BadRequestException,
    Injectable,
    Optional,
    Inject,
} from '@nestjs/common';
import axios, { AxiosError } from 'axios';
import { lookup } from 'dns/promises';

/**
 * Cloud regions follow tight naming rules (AWS: us-east-1, GCP:
 * us-central1). We only accept that shape when building URLs with
 * user-provided regions so an attacker can't smuggle path traversal or
 * hostname injection through the region field (e.g. "evil.com/?").
 */
const REGION_PATTERN = /^[a-z0-9-]{2,32}$/;

function assertSafeRegion(region: string): void {
    if (!REGION_PATTERN.test(region)) {
        throw new BadRequestException(
            `Invalid region "${region}". Expected lowercase letters, digits, or hyphens.`,
        );
    }
}

/**
 * Guard user-provided base URLs against SSRF before making outbound
 * HTTP calls:
 *   - Require https:// (reject http:, file:, javascript:, etc.)
 *   - Resolve the hostname and reject any loopback / link-local /
 *     RFC1918 private address (including IPv6 equivalents). Stops an
 *     authenticated caller from probing internal infra, the cloud
 *     metadata service (169.254.169.254), or localhost services.
 *
 * This vouches only for what the host resolves to NOW. A review call re-checks
 * the address when it connects (`gatewayGuardedFetch`, applied in
 * `buildModelFromSlot`), so a host whose answer changes later is refused then.
 *
 * A self-hosted operator can allow its private gateways
 * (`API_ALLOWED_PRIVATE_HOSTS`, #2381); a host it names may also be
 * reached over plain http, since a gateway inside the network rarely has a
 * certificate. Metadata and link-local addresses stay refused regardless.
 */
export async function assertSafeOpenAICompatibleUrl(
    rawUrl: string,
): Promise<void> {
    let parsed: URL;
    try {
        parsed = new URL(rawUrl);
    } catch {
        throw new BadRequestException('baseURL is not a valid URL.');
    }
    const port = urlPort(parsed);
    const operatorNamedHost =
        parsed.protocol === 'http:' &&
        isAllowedPrivateHostName(parsed.hostname, port);
    if (parsed.protocol !== 'https:' && !operatorNamedHost) {
        throw new BadRequestException(
            'baseURL must use https:// for security.',
        );
    }

    // Not a security rule, but the same seam: a base URL that already carries the
    // provider's own endpoint path (…/chat/completions) is appended to a SECOND
    // time and 404s on every call. Every caller of this guard — the save path,
    // the connection probe and the model-listing fetcher — wants to reject it, so
    // it lives here rather than in three places. Checked BEFORE the DNS lookup:
    // it is pure string work, and a wrong path should report the wrong path, not
    // whatever the resolver happens to say about the host.
    const hygiene = describeBaseUrlProblem(rawUrl);
    if (hygiene) {
        throw new BadRequestException(hygiene);
    }
    // An IP literal is the address itself; a bracketed IPv6 one is not a name
    // the resolver knows, so it is judged as written instead of looked up.
    const literal = ipLiteral(parsed.hostname);
    let addresses: Array<{ address: string; family: number }>;
    try {
        addresses = literal
            ? [{ address: literal, family: literal.includes(':') ? 6 : 4 }]
            : await lookup(parsed.hostname, { all: true });
    } catch {
        throw new BadRequestException(
            `Couldn't resolve host "${parsed.hostname}". Check the base URL.`,
        );
    }
    const refuses = addressRefusal(parsed.hostname, port);
    for (const { address } of addresses) {
        if (refuses(address)) {
            throw new BadRequestException(
                // The address is named only when the org typed it: what a
                // name resolved to on the platform's network stays there.
                `baseURL resolves to a private or reserved address${literal ? ` (${address})` : ''}. Point it at a public provider endpoint.${allowanceHint(address)}`,
            );
        }
    }
}

/** On a self-hosted install, where the gateway may live on the private
 *  network, say who can allow it. Cloud has no such setting to point at. */
function allowanceHint(address: string): string {
    if (environment.API_CLOUD_MODE || isMetadataAddress(address)) return '';
    return ` On a self-hosted install, the operator can allow a private gateway with ${ALLOWED_PRIVATE_HOSTS_ENV}.`;
}

/** A 404 whose message says the requested MODEL is missing (OpenAI's
 *  `model_not_found`, "The model `x` does not exist"), as opposed to a route
 *  that does not exist, which is what a missing `/v1` produces. */
function namesMissingModel(providerMessage: string | undefined): boolean {
    const said = providerMessage ?? '';
    return (
        /model_not_found|no such model|unknown model/i.test(said) ||
        /\bmodel\b(?:[^.]|\.\w){0,80}\b(does not exist|not found)/i.test(said)
    );
}

/**
 * What a 404 means — asked of the provider first, guessed at only in silence.
 *
 * A status code alone cannot distinguish a wrong base URL from a model nobody
 * can route to, so the old fixed sentence ("the base URL is wrong, or the API
 * path isn't on your plan") was a guess dressed as a diagnosis — and it was
 * wrong in the case that actually reached a customer. OpenRouter had answered,
 * in full, that the account's allowed-providers setting permitted no upstream
 * serving the requested model, and named the page to change it. We replaced
 * that with the guess, and the customer spent the day regenerating a key that
 * was never the problem.
 *
 * So: when the provider explained itself, defer to it and say only what the
 * status adds. The fixed sentence survives for the case it was written for —
 * a 404 with no explanation at all, where a wrong endpoint really is the most
 * likely cause.
 */
export function notFoundAdvice(providerMessage: string | undefined): string {
    const said = (providerMessage ?? '').toLowerCase();

    // Routing was refused, not addressing: the model exists and the key is
    // valid, but the account allows no upstream that serves it. Naming the
    // setting is the whole fix — nothing about the key or the URL will help.
    if (
        said.includes('allowed-providers') ||
        said.includes('allowed providers') ||
        (said.includes('no allowed') && said.includes('provider'))
    ) {
        return 'Your provider account allows no upstream that serves this model, so the request has nowhere to route. Allow one of the providers the model is served by, or choose a model your current ones serve — this is a routing setting on the provider account, not a problem with the key.';
    }

    if (said.trim()) {
        return 'The provider returned 404 for this request. Its own explanation is below — it names the cause more precisely than the status code can.';
    }

    return "The provider returned 404. Either the base URL is wrong for this provider, or the API path isn't exposed on your plan.";
}

export type TestByokResultCode =
    | 'ok'
    | 'auth'
    | 'not_found'
    | 'bad_request'
    | 'payment'
    | 'rate_limit'
    | 'server_error'
    | 'network'
    | 'unknown';

export type TestByokResult = {
    ok: boolean;
    code: TestByokResultCode;
    latencyMs: number;
    /** Short, user-friendly explanation of the failure. */
    message?: string;
    /** Raw error message surfaced by the provider (e.g. "model 'x' does not exist"). */
    providerMessage?: string;
    /** HTTP status returned by the provider, when applicable. */
    httpStatus?: number;
    /**
     * HOW a successful result was established, because the two are not the same
     * promise and the screen must not make the stronger one on the weaker
     * evidence.
     *
     * `'catalog'` — the provider's model list was fetched with the org's own
     * credentials and the model was in it. That proves the key authenticates and
     * the id exists; it does NOT prove the model can be run, because listing is
     * not routing. A model can sit in the catalog and still be unreachable for
     * this account.
     *
     * `'probe'` — a real one-token request was sent and answered. That is the
     * strong claim.
     *
     * Absent on failures, and on successes from paths that always probe.
     */
    verifiedBy?: 'catalog' | 'probe';
    /** Set on a SUCCESSFUL test whose Custom reasoning override was partly (or
     *  wholly) ignored by the provider's adapter. The connection is fine; the
     *  config is not doing what the user thinks. Advisory on purpose — a working
     *  credential must stay testable and savable. */
    warning?: string;
};

type TestByokInput = {
    provider: string;
    apiKey?: string;
    baseURL?: string;
    model?: string;
    /** The temperature the user configured — validated against the model's
     *  policy and sent (resolved) on the real chat probe so the Test exercises
     *  the exact request shape the review will make. */
    temperature?: number;
    /** The reasoning effort the user picked ('none' = thinking off) — validated
     *  against the model's traits so an "off" on an always-thinking model fails
     *  the Test instead of being silently ignored at review time. */
    reasoningEffort?: 'none' | 'low' | 'medium' | 'high';
    /** Raw provider-options JSON the user pasted. It becomes `providerOptions`
     *  at review time, so the probe sends it too — a malformed or wrong-shaped
     *  override used to save clean and only surface on the first review. */
    reasoningConfigOverride?: string;
    /** Completion cap the slot will carry. */
    maxOutputTokens?: number;
    /** OpenRouter upstream pinning — a pin that no upstream can serve fails the
     *  Test now instead of every review afterwards. */
    openrouterProviderOrder?: string[];
    openrouterAllowFallbacks?: boolean;
    vertexLocation?: string;
    awsBearerToken?: string;
    awsAccessKeyId?: string;
    awsSecretAccessKey?: string;
    awsRegion?: string;
    awsSessionToken?: string;
    customHeaders?: Record<string, string>;
    credentialId?: string;
    byokModelId?: string;
};

const TEST_TIMEOUT_MS = 15_000;

/** A response body as text, for the classifier; undefined when it has none
 *  or can't be written (a cycle). */
function bodyText(body: unknown): string | undefined {
    if (body === undefined || body === null) return undefined;
    if (typeof body === 'string') return body;
    try {
        return JSON.stringify(body);
    } catch {
        return undefined;
    }
}

/**
 * Where a Test pointed the probe, for the log line: the host only. The path
 * and query can carry a key (`?api-key=`), and `URL.host` leaves out any
 * `user:pass@`. Undefined when the request named no baseURL (the provider's
 * own endpoint was used).
 */
export function probeTargetForLog(baseURL?: string): string | undefined {
    const raw = baseURL?.trim();
    if (!raw) return undefined;
    try {
        return new URL(raw).host || '(no host)';
    } catch {
        return '(invalid URL)';
    }
}

const TRAILING_PUNCTUATION = new Set(['.', ',', ';', ':', ')', ']']);

/**
 * A message for the log line, with every URL in it cut to its host. The
 * messages shown in the form quote the URL the user typed (a suggested `/v1`,
 * a protocol hint), and that path can carry a key.
 */
export function hostsOnlyForLog(text?: string): string {
    if (!text) return '';
    return text.replace(/https?:\/\/[^\s"'<>]+/gi, (match) => {
        // Punctuation that ends the sentence, not the URL.
        let end = match.length;
        while (end > 0 && TRAILING_PUNCTUATION.has(match[end - 1])) {
            end -= 1;
        }
        const host = probeTargetForLog(match.slice(0, end));
        return `${host === '(invalid URL)' ? '(url)' : `(host ${host})`}${match.slice(end)}`;
    });
}

/** The three fields a probe log line may read; nothing else leaves the input. */
function probeFields(
    input?: TestByokInput,
): Pick<TestByokInput, 'provider' | 'model' | 'baseURL'> {
    return {
        provider: input?.provider,
        model: input?.model,
        baseURL: input?.baseURL,
    };
}

/**
 * provider, model and, when the request named one, the host probed. Takes
 * only those three fields, so the API key and the pasted provider options
 * never reach the log line.
 */
export function describeProbe(
    input?: Pick<TestByokInput, 'provider' | 'model' | 'baseURL'>,
): string {
    const { provider, model, baseURL } = input ?? {};
    const host = probeTargetForLog(baseURL);
    return `provider=${provider} model=${model ?? '(none)'}${host ? ` host=${host}` : ''}`;
}

@Injectable()
export class TestByokConnectionUseCase {
    private readonly logger = createLogger(TestByokConnectionUseCase.name);

    constructor(
        private readonly providerService: ProviderService,
        @Optional()
        @Inject(KODUS_PROVIDER_GATE_TOKEN)
        private readonly kodusGate?: KodusProviderGate,
        @Optional()
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService?: IOrganizationParametersService,
    ) {}

    /**
     * Public entry: run the connection test and emit ONE greppable observability
     * line per outcome — `[LLM-SUCCESS]` or `[LLM-ERROR]` — so a failed "Test
     * connection" in the web is findable in the logs (provider / model / code /
     * HTTP status / provider message) instead of dying silently in the UI. Input
     * rejections (BadRequestException) are logged too, then re-thrown unchanged.
     */
    async execute(
        input: TestByokInput,
        organizationId?: string,
    ): Promise<TestByokResult> {
        try {
            // Private alpha: no probe on Kodus's own accounts for an org
            // outside it (the probe is a real, billed upstream call).
            if (
                isPlatformFundedProvider(input?.provider) &&
                !(await this.kodusGate?.isEnabledFor(organizationId))
            ) {
                this.logger.warn({
                    message:
                        'Refused to probe the Kodus provider: org outside the private alpha',
                    context: TestByokConnectionUseCase.name,
                    metadata: { organizationId, provider: input?.provider },
                });
                throw new BadRequestException(
                    KODUS_PROVIDER_NOT_ENABLED_MESSAGE,
                );
            }
            const resolvedInput = await this.mergeStoredCredentialForProbe(
                input,
                organizationId,
            );
            const result = await this.runTest(resolvedInput);
            this.logTestOutcome(resolvedInput, result, organizationId);
            // Everything this use case does is a REAL call to the provider, so
            // a pass here is the strong claim. Stamping it once at the boundary
            // rather than on each of the six success returns keeps the next one
            // honest by default — an unstamped pass would silently read as the
            // weaker catalog check on the screen.
            return result.ok
                ? { verifiedBy: 'probe' as const, ...result }
                : result;
        } catch (err) {
            this.logger.warn({
                message: `${LLM_ERROR_TAG} BYOK connection test rejected: ${describeProbe(probeFields(input))} — ${hostsOnlyForLog((err as Error)?.message) || 'invalid request'}`,
                context: TestByokConnectionUseCase.name,
                metadata: { organizationId },
            });
            throw err;
        }
    }

    /** Emit the tagged success/failure line for a completed (non-thrown) test. */
    private logTestOutcome(
        input: TestByokInput,
        result: TestByokResult,
        organizationId?: string,
    ): void {
        const where = describeProbe(probeFields(input));
        if (result.ok) {
            // A degraded success — connected, but an override the user pasted
            // reached no parameter — carries a `warning` the UI shows. Fold it
            // into the same [LLM-SUCCESS] line (it DID succeed) so the silent
            // drop is greppable in the logs, not just visible in the form:
            // `[LLM-SUCCESS].*warning=` sweeps exactly these.
            this.logger.log({
                message: `${LLM_SUCCESS_TAG} BYOK connection test ok: ${where} latency=${result.latencyMs}ms${result.warning ? ` warning=${JSON.stringify(hostsOnlyForLog(result.warning))}` : ''}`,
                context: TestByokConnectionUseCase.name,
                metadata: { organizationId },
            });
            return;
        }
        this.logger.warn({
            message: `${LLM_ERROR_TAG} BYOK connection test failed: ${where} code=${result.code}${result.httpStatus ? ` status=${result.httpStatus}` : ''}${result.providerMessage ? ` providerMsg=${JSON.stringify(hostsOnlyForLog(result.providerMessage))}` : ''} — ${hostsOnlyForLog(result.message)}`,
            context: TestByokConnectionUseCase.name,
            metadata: { organizationId },
        });
    }

    private async mergeStoredCredentialForProbe(
        input: TestByokInput,
        organizationId?: string,
    ): Promise<TestByokInput> {
        const needsApiKey = !input.apiKey?.trim();
        const hasMaskedHeader =
            input.customHeaders !== undefined &&
            typeof input.customHeaders === 'object' &&
            !Array.isArray(input.customHeaders) &&
            Object.values(input.customHeaders).some(
                (v) =>
                    typeof v === 'string' &&
                    (!v.trim() ||
                        v.includes('•') ||
                        /^.{2}\.{3}.{3}$/.test(v.trim())),
            );

        if (
            !input.credentialId ||
            !organizationId ||
            !this.organizationParametersService ||
            (!needsApiKey && !hasMaskedHeader)
        ) {
            return input;
        }

        const slot = await resolveByokSlot(
            this.organizationParametersService,
            input.provider,
            { organizationId } as any,
            input.credentialId,
        );
        if (!slot) {
            return input;
        }

        // Never send a stored secret (apiKey or saved header value) to a
        // different endpoint than the one it was saved for. Compare URL origin
        // case-insensitively while preserving pathname and query casing.
        const isSameEndpoint = (a?: string, b?: string): boolean => {
            const ta = (a ?? '').trim();
            const tb = (b ?? '').trim();
            if (!ta && !tb) return true;
            if (!ta || !tb) return false;
            try {
                const ua = new URL(ta);
                const ub = new URL(tb);
                return (
                    ua.origin === ub.origin &&
                    ua.pathname.replace(/\/+$/, '') ===
                        ub.pathname.replace(/\/+$/, '') &&
                    ua.search === ub.search
                );
            } catch {
                return false;
            }
        };
        if (
            input.baseURL !== undefined &&
            !isSameEndpoint(input.baseURL, slot.baseURL)
        ) {
            return input;
        }

        let mergedHeaders = input.customHeaders;
        if (hasMaskedHeader && input.customHeaders) {
            const storedByLower = new Map<string, string>();
            for (const [k, v] of Object.entries(slot.customHeaders ?? {})) {
                storedByLower.set(k.toLowerCase(), v);
            }
            const nextHeaders: Record<string, string> = {};
            for (const [name, rawValue] of Object.entries(
                input.customHeaders,
            )) {
                const trimmed =
                    typeof rawValue === 'string' ? rawValue.trim() : '';
                const isMask =
                    !trimmed ||
                    trimmed.includes('•') ||
                    /^.{2}\.{3}.{3}$/.test(trimmed);
                if (isMask) {
                    const storedVal =
                        slot.customHeaders?.[name] ??
                        storedByLower.get(name.toLowerCase());
                    if (!storedVal) {
                        throw new BadRequestException(
                            'Custom header value is required when no saved header exists.',
                        );
                    }
                    nextHeaders[name] = storedVal;
                } else {
                    nextHeaders[name] = rawValue;
                }
            }
            mergedHeaders = nextHeaders;
        }

        return {
            ...input,
            apiKey: needsApiKey ? slot.apiKey : input.apiKey,
            baseURL: input.baseURL ?? slot.baseURL,
            customHeaders: mergedHeaders,
            byokModelId: input.byokModelId ?? slot.byokModelId,
        };
    }

    private async runTest(input: TestByokInput): Promise<TestByokResult> {
        const { provider, apiKey, baseURL } = input;

        if (!this.providerService.isProviderSupported(provider)) {
            throw new BadRequestException(`Unsupported provider: ${provider}`);
        }

        const byokProvider = provider as BYOKProvider;

        // Validate the configured tuning (temperature / reasoning) against the
        // MODEL's own rules BEFORE spending a network round-trip. The runtime
        // silently self-corrects a mis-set value (a `fixed` temperature is sent
        // over whatever is stored), so a mismatch never 400s at review time — it
        // is just ignored. Surfacing it here tells the user the value won't be
        // used before they save a config that quietly disagrees with it.
        const tuningIssues = validateModelTuning({
            provider,
            model: input.model,
            temperature: input.temperature,
            reasoningEffort: input.reasoningEffort,
        });
        if (tuningIssues.length > 0) {
            return {
                ok: false,
                code: 'bad_request',
                latencyMs: 0,
                message: tuningIssues.map((i) => i.message).join(' '),
            };
        }

        if (input.customHeaders !== undefined) {
            try {
                validateCustomHeaders(input.customHeaders);
            } catch (err) {
                if (err instanceof CustomHeaderValidationError) {
                    throw new BadRequestException(err.message);
                }
                throw err;
            }
        }

        // Vertex: SA JSON (apiKey) + optional location. Validate auth via
        // google-auth-library getAccessToken() then probe the regional
        // Vertex endpoint — mirrors what the real LLM call will do.
        if (byokProvider === BYOKProvider.GOOGLE_VERTEX) {
            if (!apiKey?.trim()) {
                throw new BadRequestException(
                    'apiKey (service account JSON, raw or base64-encoded) is required for Google Vertex',
                );
            }
            return await this.testVertex(
                apiKey,
                input.vertexLocation,
                input.model,
            );
        }

        // Bedrock: prefer the bearer API key path (2025+ auth). Fall back
        // to static IAM user creds (SigV4) when no bearer token is given.
        if (byokProvider === BYOKProvider.AMAZON_BEDROCK) {
            const region = input.awsRegion?.trim() || 'us-east-1';

            // With a model chosen, run the review's own call like every other
            // provider does. This branch used to answer a WEAKER question for
            // Bedrock alone — `GET /foundation-models` proves the credential and
            // nothing else — which is the exact fallback the runtime probe
            // replaced everywhere else. It is also why four live Bedrock slots
            // could carry a reasoning effort that reaches no parameter and still
            // show a green Test: the button never made the call that would have
            // shown it.
            //
            // The credential-only checks stay for a model-less test, which is
            // the case they were written for.
            if (input.model?.trim()) {
                return await this.probeViaRuntime(input, baseURL);
            }

            if (input.awsBearerToken?.trim()) {
                return await this.testBedrockBearer(
                    input.awsBearerToken.trim(),
                    region,
                );
            }

            if (
                !input.awsAccessKeyId?.trim() ||
                !input.awsSecretAccessKey?.trim()
            ) {
                throw new BadRequestException(
                    'Provide either a Bedrock API key (awsBearerToken) or IAM user credentials (awsAccessKeyId + awsSecretAccessKey).',
                );
            }
            return await this.testBedrockSigV4({
                accessKeyId: input.awsAccessKeyId,
                secretAccessKey: input.awsSecretAccessKey,
                sessionToken: input.awsSessionToken,
                region,
            });
        }

        // A platform-funded (`kodus`) slot has no key to type — the probe still
        // runs the real call, with the platform key resolved inside build().
        if (!apiKey?.trim() && !isPlatformFundedProvider(byokProvider)) {
            throw new BadRequestException('apiKey is required');
        }

        if (
            byokProvider === BYOKProvider.OPENAI_COMPATIBLE &&
            !baseURL?.trim()
        ) {
            throw new BadRequestException(
                'baseURL is required for openai_compatible',
            );
        }

        // ONE probe for every provider: build the model through the runtime
        // resolver and issue a minimal real call. The per-provider switch that
        // used to live here rebuilt each request by hand, which is why it drifted
        // — it never emitted reasoning, sent temperature on only one transport,
        // and had no case for Azure at all (which threw "Unsupported provider"
        // and made the provider impossible to connect). Going through
        // `resolveModelConfig` means every per-model fact the provider modules
        // own applies here automatically, and keeps applying when they change.
        //
        // Brands with a canonical endpoint (Kimi/GLM) resolve it from the module,
        // exactly as the model build does, so a key-only connect carries no
        // baseURL and still probes the right host.
        const effectiveBaseURL =
            baseURL?.trim() ||
            (REGISTRY.has(byokProvider)
                ? REGISTRY.get(byokProvider).defaultBaseURL
                : undefined);

        if (
            byokProvider === BYOKProvider.ANTHROPIC_COMPATIBLE &&
            !effectiveBaseURL
        ) {
            throw new BadRequestException(
                `baseURL is required for ${byokProvider}`,
            );
        }

        // A probe now PROVES the model, so it needs one. Previously a
        // model-less Test fell back to listing models, which answered a
        // different question ("is the key valid?") while the button claimed the
        // config works — the weaker signal this refactor exists to remove.
        if (!input.model?.trim()) {
            return {
                ok: false,
                code: 'bad_request',
                latencyMs: 0,
                message:
                    'Pick the model first — the connection test runs a real request with it, so it can tell you the model works and not just that the key is valid.',
            };
        }

        // SSRF guard: only a user-supplied endpoint is attacker-controlled. Runs
        // BEFORE the model is built so a private/reserved target never receives
        // the credential.
        //
        // Gated on the NAMESPACE, not on two literal provider ids. The literals
        // were a regression: the guard this replaced asked the registry which
        // providers speak the Anthropic protocol, which also covers the branded
        // ones (Moonshot, Z.ai, and any brand added later). Those declare
        // `baseURL` in their settings schema — the canonical endpoint is only a
        // DEFAULT — so a request naming `moonshot` with an arbitrary baseURL
        // reached probeSlotCall and made a server-side call to it, ungated.
        //
        // Narrower than it looks, and worth stating so the next reader does not
        // over- or under-rate it: the SAVE path validates every provider's
        // baseURL, so such a URL was never persisted and never reached a review.
        // The window was this endpoint alone — which is still an outbound request
        // to a host the caller chose, i.e. the whole SSRF primitive.
        // Caught before the SSRF check because it is a shape error, not a safety
        // one: the request could never have worked, so reporting "we could not
        // reach it" would name the wrong cause.
        const mismatch = describeProtocolMismatch(
            byokProvider,
            effectiveBaseURL,
        );
        if (mismatch) {
            return {
                ok: false,
                code: 'bad_request',
                latencyMs: 0,
                message: mismatch,
            };
        }

        // The guard used to enumerate PROTOCOLS — openai_compatible,
        // anthropic_compatible, and the brands whose namespace is 'anthropic'.
        // That answered the wrong question. What makes a probe dangerous is not
        // which protocol it speaks, it is whether the URL came from the USER,
        // and ten provider modules declare a `baseURL` in their settings schema
        // while only three matched the old condition. `openai`, `anthropic`,
        // `google_gemini`, `open_router`, `novita` and `azure` all let a user
        // type an endpoint that this probe would then fetch with no check —
        // including a link-local address like the cloud metadata service.
        //
        // Asked of the schema instead, so a provider that GAINS a baseURL is
        // covered the day it does, without anyone remembering this line.
        const acceptsUserBaseUrl =
            REGISTRY.has(byokProvider) &&
            'baseURL' in
                ((REGISTRY.get(byokProvider).settingsSchema as any)?.shape ??
                    {});
        // Only when there IS a URL: a native provider left on its own endpoint
        // has nothing user-supplied to validate.
        if (acceptsUserBaseUrl && effectiveBaseURL) {
            await assertSafeOpenAICompatibleUrl(effectiveBaseURL);
        }

        const result = await this.probeViaRuntime(input, effectiveBaseURL);
        // Both OpenAI-protocol transports dial `<base URL>/responses` or
        // `/chat/completions` verbatim, so a URL typed without its version 404s
        // on every call (#2150). Not when the provider says the model is missing:
        // then the URL was reached, and blaming it would hide the reason.
        const versioned =
            result.code === 'not_found' &&
            (byokProvider === BYOKProvider.OPENAI ||
                byokProvider === BYOKProvider.OPENAI_COMPATIBLE) &&
            effectiveBaseURL &&
            !namesMissingModel(result.providerMessage)
                ? suggestApiVersion(effectiveBaseURL)
                : undefined;
        return versioned
            ? {
                  ...result,
                  message:
                      `${result.message ?? ''} The base URL has no API version, and OpenAI-protocol gateways usually serve under /v1: try ${versioned}.`.trim(),
              }
            : result;
    }

    /**
     * Build the slot the SAVE would persist and issue the review's own call
     * against it. This is what makes "Test" mean "this exact config works":
     * temperature, reasoning effort, a raw reasoning override and the OpenRouter
     * pins all ride the slot, so a value that the provider will reject fails here
     * instead of at the first review.
     */
    private async probeViaRuntime(
        input: TestByokInput,
        baseURL?: string,
    ): Promise<TestByokResult> {
        const start = Date.now();
        try {
            const probe = await probeSlotCall(
                this.slotFromInput(input, baseURL),
                { timeoutMs: TEST_TIMEOUT_MS },
            );
            // A passing test used to say only "the credential and model work",
            // which is true and incomplete: an override the adapter silently
            // dropped passes too, and the user walks away believing they
            // configured something they did not. The probe already built the real
            // request, so it can say which of their keys survived it.
            return {
                ok: true,
                code: 'ok',
                latencyMs: Date.now() - start,
                // The two ways a reasoning setting can do nothing: a Custom
                // override the adapter rejected, or a preset effort no parameter
                // could carry. They are mutually exclusive by construction — the
                // override REPLACES the preset — so one field says either.
                // A doubled base URL is deliberately NOT reported here: the
                // hygiene gate above rejects it outright, with the corrected URL
                // in the message. Telling the user to fix the stored value beats
                // telling them it worked anyway, so that path never reaches a
                // warning — the runtime repair exists for the reviews already
                // running, not for the person standing at the form.
                warning:
                    describeUnreachedKeys(probe.unreachedOverrideKeys) ??
                    (probe.droppedReasoningEffort
                        ? describeDroppedEffort(probe.droppedReasoningEffort)
                        : undefined),
            };
        } catch (err) {
            return this.normalizeError(err, Date.now() - start);
        }
    }

    /**
     * The form's values as the runtime slot they will become. Every secret is
     * re-encrypted because a slot carries ciphertext by contract (the model
     * build decrypts it downstream) — the probe must not be the one path that
     * hands the builder a raw secret and quietly changes that invariant.
     * `apiKey` was the only field this covered; the Bedrock aws* secrets were
     * forwarded as plaintext, and `bedrockModelFromCredentials` unconditionally
     * decrypt()s them, so a real Bedrock credential blew up
     * `createDecipheriv` on a plaintext value with "Invalid initialization
     * vector" the moment a model was picked and the probe went through the
     * runtime slot instead of the credential-only bearer/SigV4 checks.
     */
    private slotFromInput(
        input: TestByokInput,
        baseURL?: string,
    ): NormalizedModel {
        // Encrypts whenever a value is present, even whitespace-only — gating on
        // `.trim()` truthiness here while `bedrockModelFromCredentials` decrypts
        // on plain truthiness would leave a whitespace-only secret unencrypted,
        // reintroducing the exact "Invalid initialization vector" crash this
        // method exists to prevent.
        const encryptIfPresent = (v?: string): string | undefined =>
            v !== undefined ? encrypt(v) : undefined;
        const validatedHeaders =
            input.customHeaders !== undefined
                ? validateCustomHeaders(input.customHeaders)
                : undefined;
        const encryptedHeaders =
            validatedHeaders && Object.keys(validatedHeaders).length > 0
                ? Object.fromEntries(
                      Object.entries(validatedHeaders).map(([name, value]) => [
                          name,
                          encrypt(value),
                      ]),
                  )
                : undefined;

        return {
            provider: input.provider as BYOKProvider,
            apiKey: encrypt(input.apiKey ?? ''),
            model: input.model?.trim() ?? '',
            ...(input.byokModelId ? { byokModelId: input.byokModelId } : {}),
            ...(input.credentialId ? { credentialId: input.credentialId } : {}),
            baseURL: baseURL?.trim() || undefined,
            ...(encryptedHeaders ? { customHeaders: encryptedHeaders } : {}),
            temperature: input.temperature,
            reasoningEffort: input.reasoningEffort,
            reasoningConfigOverride: input.reasoningConfigOverride,
            maxOutputTokens: input.maxOutputTokens,
            openrouterProviderOrder: input.openrouterProviderOrder,
            openrouterAllowFallbacks: input.openrouterAllowFallbacks,
            vertexLocation: input.vertexLocation,
            awsBearerToken: encryptIfPresent(input.awsBearerToken),
            awsAccessKeyId: encryptIfPresent(input.awsAccessKeyId),
            awsSecretAccessKey: encryptIfPresent(input.awsSecretAccessKey),
            awsRegion: input.awsRegion,
            awsSessionToken: encryptIfPresent(input.awsSessionToken),
        } as NormalizedModel;
    }

    private async testVertex(
        saJsonOrBase64: string,
        location?: string,
        modelId?: string,
    ): Promise<TestByokResult> {
        const start = Date.now();

        // Accept the SA key as raw JSON (pasted file contents) or as
        // base64-encoded JSON. base64 of a JSON object always starts with
        // `ey` (from `{"`); raw JSON starts with `{`, so the leading char
        // disambiguates the two forms unambiguously.
        let credentials: { project_id?: string; client_email?: string };
        try {
            const trimmed = (saJsonOrBase64 || '').trim();
            const decoded = trimmed.startsWith('{')
                ? trimmed
                : Buffer.from(trimmed, 'base64').toString('utf-8');
            credentials = JSON.parse(decoded);
        } catch {
            return {
                ok: false,
                code: 'bad_request',
                latencyMs: Date.now() - start,
                message:
                    "The service account key isn't valid JSON (or base64-encoded JSON). Paste the contents of your service account JSON file.",
            };
        }

        try {
            assertVertexServiceAccountKey(JSON.stringify(credentials));
        } catch (error) {
            return {
                ok: false,
                code: 'bad_request',
                latencyMs: Date.now() - start,
                message: (error as Error).message,
            };
        }

        if (!credentials.project_id) {
            return {
                ok: false,
                code: 'bad_request',
                latencyMs: Date.now() - start,
                message:
                    "The service account JSON doesn't contain a project_id. Make sure you're pasting a valid GCP service account key, not an OAuth client or AI Studio key.",
            };
        }

        try {
            const { GoogleAuth } = await import('google-auth-library');
            const auth = new GoogleAuth({
                credentials: credentials as any,
                scopes: ['https://www.googleapis.com/auth/cloud-platform'],
            });
            const client = await auth.getClient();
            // Default to the global endpoint — serves all Claude + Gemini
            // models on Vertex, so users don't need to know per-model region
            // availability (us-central1 doesn't serve Claude).
            const region = location?.trim() || 'global';
            assertSafeRegion(region);
            // GCP project IDs: 6-30 chars, lowercase letters/digits/hyphens,
            // must start with a letter. Sanity-check the SA key's project.
            if (
                !/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/.test(credentials.project_id)
            ) {
                return {
                    ok: false,
                    code: 'bad_request',
                    latencyMs: Date.now() - start,
                    message:
                        'The service account JSON has an unusual project_id. Expected lowercase letters, digits, and hyphens.',
                };
            }
            // Global endpoint has no region prefix; regional endpoints do.
            const host =
                region === 'global'
                    ? 'aiplatform.googleapis.com'
                    : `${region}-aiplatform.googleapis.com`;
            const projectPath = `projects/${credentials.project_id}/locations/${region}`;
            const model = (modelId || '').trim();

            // No model to validate (shouldn't happen for BYOK) → fall back to
            // a pure auth/API-enabled probe via ListModels.
            if (!model) {
                const res = await client.request({
                    url: `https://${host}/v1/${projectPath}/models?pageSize=1`,
                    method: 'GET',
                    timeout: TEST_TIMEOUT_MS,
                });
                return {
                    ok: true,
                    code: 'ok',
                    latencyMs: Date.now() - start,
                    httpStatus: res.status,
                };
            }

            // Guard the model id before putting it in the URL path.
            if (!/^[a-zA-Z0-9][a-zA-Z0-9._@-]*$/.test(model)) {
                return {
                    ok: false,
                    code: 'bad_request',
                    latencyMs: Date.now() - start,
                    message: `"${model}" doesn't look like a valid Vertex model id.`,
                };
            }

            // Probe the REAL model with a 1-token call on the same endpoint
            // the review uses, so an unavailable model/region fails here.
            const isClaude = /^claude[-_]/i.test(model);
            const publisher = isClaude ? 'anthropic' : 'google';
            const verb = isClaude ? 'rawPredict' : 'generateContent';
            const probeUrl = `https://${host}/v1/${projectPath}/publishers/${publisher}/models/${model}:${verb}`;
            const data = isClaude
                ? {
                      anthropic_version: 'vertex-2023-10-16',
                      messages: [{ role: 'user', content: 'ping' }],
                      max_tokens: 1,
                  }
                : {
                      contents: [{ role: 'user', parts: [{ text: 'ping' }] }],
                      generationConfig: { maxOutputTokens: 1 },
                  };

            try {
                const res = await client.request({
                    url: probeUrl,
                    method: 'POST',
                    data,
                    timeout: TEST_TIMEOUT_MS,
                });
                return {
                    ok: true,
                    code: 'ok',
                    latencyMs: Date.now() - start,
                    httpStatus: res.status,
                };
            } catch (probeErr) {
                const status =
                    (probeErr as any)?.response?.status ??
                    (probeErr as any)?.status ??
                    (probeErr as any)?.code;
                if (status === 404) {
                    // Vertex returns 404 NOT_FOUND both when the model doesn't
                    // exist in the region AND when the project hasn't enabled
                    // it. The latter is the common case for Anthropic models
                    // (each must be enabled in Model Garden first), so guide
                    // the user there.
                    const provider = isClaude ? 'Anthropic' : 'Google';
                    return {
                        ok: false,
                        code: 'bad_request',
                        latencyMs: Date.now() - start,
                        message: `Your Google Cloud project doesn't have access to "${model}" in region "${region}". Enable it for the project in Vertex AI Model Garden (search "${provider}" → the model → "Enable"/accept terms), then test again. If it's already enabled, double-check the model id and region.`,
                    };
                }
                throw probeErr; // 401/403/429/5xx → normalizeError below
            }
        } catch (err) {
            return this.normalizeError(err, Date.now() - start);
        }
    }

    /**
     * Validate a Bedrock API key (bearer token) by probing the Bedrock
     * ListFoundationModels endpoint with `Authorization: Bearer <token>`.
     * The modern, recommended auth path for Bedrock.
     */
    private async testBedrockBearer(
        token: string,
        region: string,
    ): Promise<TestByokResult> {
        assertSafeRegion(region);
        const start = Date.now();
        try {
            const url = `https://bedrock.${region}.amazonaws.com/foundation-models`;
            const res = await fetch(url, {
                method: 'GET',
                headers: {
                    Authorization: `Bearer ${token}`,
                },
                signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
            });

            if (res.ok) {
                return {
                    ok: true,
                    code: 'ok',
                    latencyMs: Date.now() - start,
                    httpStatus: res.status,
                };
            }

            const body = await res.text().catch(() => '');
            return this.buildBedrockError(res.status, body, start, region);
        } catch (err) {
            return this.normalizeError(err, Date.now() - start);
        }
    }

    /**
     * Validate AWS IAM credentials by calling STS GetCallerIdentity — a
     * free, universally-available call that confirms the keys are live
     * without requiring any Bedrock model access. Used as fallback when
     * the user is on static IAM auth instead of Bedrock API keys.
     */
    private async testBedrockSigV4(creds: {
        accessKeyId: string;
        secretAccessKey: string;
        sessionToken?: string;
        region: string;
    }): Promise<TestByokResult> {
        assertSafeRegion(creds.region);
        const start = Date.now();
        try {
            const { AwsClient } = await import('aws4fetch');
            const client = new AwsClient({
                accessKeyId: creds.accessKeyId,
                secretAccessKey: creds.secretAccessKey,
                sessionToken: creds.sessionToken,
                region: creds.region,
                service: 'sts',
            });
            // STS global endpoint — GetCallerIdentity has no regional
            // authorization nuance and returns 200 for any valid signer.
            const stsUrl =
                'https://sts.amazonaws.com/?Action=GetCallerIdentity&Version=2011-06-15';
            const res = await client.fetch(stsUrl, {
                method: 'POST',
                headers: {
                    'content-type': 'application/x-www-form-urlencoded',
                },
            });

            if (!res.ok) {
                const body = await res.text().catch(() => '');
                return this.buildBedrockError(res.status, body, start);
            }

            // Keys are valid. Also verify the region is a known Bedrock
            // region by probing the service endpoint (cheap HEAD call).
            const bedrockClient = new AwsClient({
                accessKeyId: creds.accessKeyId,
                secretAccessKey: creds.secretAccessKey,
                sessionToken: creds.sessionToken,
                region: creds.region,
                service: 'bedrock',
            });
            const bedrockUrl = `https://bedrock.${creds.region}.amazonaws.com/foundation-models`;
            const bedrockRes = await bedrockClient.fetch(bedrockUrl, {
                method: 'GET',
            });

            if (!bedrockRes.ok && bedrockRes.status !== 200) {
                const body = await bedrockRes.text().catch(() => '');
                // 403 on Bedrock typically means the user doesn't have
                // bedrock:ListFoundationModels IAM perm — still an auth
                // success from STS's POV. Surface as a warning.
                if (bedrockRes.status === 403) {
                    return {
                        ok: true,
                        code: 'ok',
                        latencyMs: Date.now() - start,
                        httpStatus: 200,
                        message:
                            'STS credentials work but Bedrock ListFoundationModels returned 403. Kodus can still call models if the InvokeModel permission is granted — this is usually fine.',
                    };
                }
                return this.buildBedrockError(
                    bedrockRes.status,
                    body,
                    start,
                    creds.region,
                );
            }

            return {
                ok: true,
                code: 'ok',
                latencyMs: Date.now() - start,
                httpStatus: 200,
            };
        } catch (err) {
            return this.normalizeError(err, Date.now() - start);
        }
    }

    private buildBedrockError(
        status: number,
        body: string,
        start: number,
        region?: string,
    ): TestByokResult {
        const providerMessage =
            this.extractProviderMessage(this.parseXmlOrJson(body)) ||
            body.slice(0, 300) ||
            undefined;
        const latencyMs = Date.now() - start;
        const base = { latencyMs, httpStatus: status, providerMessage };

        if (status === 401 || status === 403) {
            return {
                ok: false,
                code: 'auth',
                ...base,
                message:
                    'AWS rejected the credentials. Check that accessKeyId / secretAccessKey are correct and active, and that the IAM user or role is allowed to call STS and Bedrock.',
            };
        }
        if (status === 404) {
            return {
                ok: false,
                code: 'not_found',
                ...base,
                message: region
                    ? `Bedrock is not reachable at region "${region}". Confirm Bedrock is enabled in that region for your account.`
                    : 'Bedrock endpoint not found.',
            };
        }
        return {
            ok: false,
            code: 'server_error',
            ...base,
            message: `AWS returned HTTP ${status} when validating credentials.`,
        };
    }

    private parseXmlOrJson(body: string): unknown {
        if (!body) return null;
        try {
            return JSON.parse(body);
        } catch {
            // AWS sometimes returns XML — extract the first <Message> block
            const match = body.match(/<Message>([^<]+)<\/Message>/);
            return match ? { message: match[1] } : null;
        }
    }

    /**
     * Any probe failure → a verdict the connect form can show. Two transports
     * reach here: the AI SDK (the unified model probe) and axios (the Vertex /
     * Bedrock auth preflights), so both are normalized onto the same
     * status-driven mapping and produce identical wording for identical
     * failures. Transport-level faults (timeout, DNS, refused) keep their own
     * messages — there is no HTTP status to map.
     */
    private normalizeError(err: unknown, latencyMs: number): TestByokResult {
        const sdk = this.sdkErrorFacts(err);
        if (sdk) {
            const providerMessage =
                this.extractProviderMessage(sdk.body) ?? sdk.message;
            return this.fromHttpStatus(
                sdk.status,
                providerMessage,
                latencyMs,
                sdk.body,
            );
        }

        if (axios.isAxiosError(err)) {
            const status = err.response?.status;
            const providerMessage = this.extractProviderMessage(
                err.response?.data,
            );

            if (typeof status === 'number') {
                return this.fromHttpStatus(
                    status,
                    providerMessage,
                    latencyMs,
                    err.response?.data,
                );
            }

            if (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT') {
                return {
                    ok: false,
                    code: 'network',
                    latencyMs,
                    message: `The request timed out after ${TEST_TIMEOUT_MS}ms. The provider may be slow or unreachable from this deployment — retry or check outbound network.`,
                };
            }

            if (
                err.code === 'ECONNREFUSED' ||
                err.code === 'ENOTFOUND' ||
                err.code === 'EAI_AGAIN'
            ) {
                return {
                    ok: false,
                    code: 'network',
                    latencyMs,
                    message: `Couldn't reach the provider (${err.code}). The base URL may be wrong, the host may be down, or your deployment can't make outbound HTTPS calls.`,
                };
            }

            return this.fromHttpStatus(
                status,
                providerMessage,
                latencyMs,
                err.response?.data,
            );
        }

        // An aborted probe is our own timeout, not a provider fault — say so
        // instead of surfacing the SDK's terse "aborted".
        if ((err as { name?: string })?.name === 'AbortError') {
            return {
                ok: false,
                code: 'network',
                latencyMs,
                message: `The request timed out after ${TEST_TIMEOUT_MS}ms. The provider may be slow or unreachable from this deployment — retry or check outbound network.`,
            };
        }

        this.logger.warn({
            message: 'Unexpected error while testing BYOK connection',
            context: TestByokConnectionUseCase.name,
            error: err as AxiosError,
        });

        return {
            ok: false,
            code: 'unknown',
            latencyMs,
            message:
                (err as Error)?.message ??
                'Unexpected error while testing the connection.',
        };
    }

    /**
     * HTTP status → user-facing verdict. Extracted verbatim from the axios
     * branch so both transports (axios for the auth preflights, the AI SDK for
     * the unified probe) hand back the same wording for the same failure.
     */
    private fromHttpStatus(
        status: number | undefined,
        providerMessage: string | undefined,
        latencyMs: number,
        /** The provider's response body, which may name what the message
         *  does not (Google's per-minute quotaId, RetryInfo). */
        responseBody?: unknown,
    ): TestByokResult {
        const base = { latencyMs, httpStatus: status, providerMessage };

        // A spent key comes back as 429, 400 (Anthropic's credit balance and
        // spend cap) or 403 (OpenRouter's key limit), and Google refuses a
        // wrong key with a 400 ("API key not valid"). The classifier the
        // review uses tells them apart from a rate limit or a bad request, so
        // the Test and the review comment never disagree about one key (QA of
        // #2700, #2792 review, #2130 QA of #2792).
        const category =
            status === 400 || status === 403 || status === 429
                ? classifyLLMError({
                      statusCode: status,
                      message: providerMessage ?? '',
                      // The body as the review's error carries it: Google
                      // names a per-minute window there, not always in the
                      // message.
                      responseBody: bodyText(responseBody),
                  }).category
                : undefined;
        if (category === LlmErrorCategory.QUOTA_EXCEEDED) {
            return {
                ok: false,
                code: 'payment',
                ...base,
                message:
                    'The provider says this key is out of credits or over its billing limit. Top up the account or adjust the plan, then save again.',
            };
        }

        if (
            status === 401 ||
            status === 403 ||
            (status === 400 && category === LlmErrorCategory.AUTH_INVALID)
        ) {
            return {
                ok: false,
                code: 'auth',
                ...base,
                message:
                    'The provider rejected this API key. Double-check it was copied in full, billing is active, and the key matches the endpoint you selected.',
            };
        }
        if (status === 404) {
            return {
                ok: false,
                code: 'not_found',
                ...base,
                message: notFoundAdvice(providerMessage),
            };
        }
        if (status === 400) {
            return {
                ok: false,
                code: 'bad_request',
                ...base,
                message:
                    'The provider rejected the request format. The key may be valid but the model ID or request shape is off — check the exact model name in the provider catalog.',
            };
        }
        if (status === 402) {
            return {
                ok: false,
                code: 'payment',
                ...base,
                message:
                    'The provider account has insufficient credits or a blocked billing status. Top up on the provider dashboard and retry.',
            };
        }
        if (status === 429) {
            return {
                ok: true,
                code: 'rate_limit',
                ...base,
                message:
                    'Rate-limited — the key works but the provider is throttling right now. Wait a moment and save again, or lower Max Concurrent Requests in Advanced settings.',
            };
        }
        if (typeof status === 'number' && status >= 500) {
            return {
                ok: false,
                code: 'server_error',
                ...base,
                message: `The provider returned HTTP ${status}. This is a provider-side error — wait a moment and retry. If it persists, check the provider status page.`,
            };
        }
        return {
            ok: false,
            code: 'unknown',
            ...base,
            message: status
                ? `The provider returned HTTP ${status} and Kodus couldn't classify the error. See the provider message below for details.`
                : "Kodus reached the provider but couldn't classify the response. See the provider message below.",
        };
    }

    /**
     * HTTP facts out of an AI SDK failure. `APICallError` carries the status and
     * the raw provider body, but under different names than axios and sometimes
     * one level down in `cause` (a provider adapter re-wrapping its transport).
     * Returns undefined for anything that isn't an SDK call failure so the axios
     * branch keeps handling the paths that still use it.
     */
    private sdkErrorFacts(
        err: unknown,
    ): { status?: number; body?: unknown; message?: string } | undefined {
        if (!err || typeof err !== 'object') return undefined;
        if (axios.isAxiosError(err)) return undefined;

        const e = err as {
            name?: string;
            message?: string;
            statusCode?: number;
            responseBody?: unknown;
            data?: unknown;
            cause?: {
                statusCode?: number;
                responseBody?: unknown;
                message?: string;
            };
        };

        const status = e.statusCode ?? e.cause?.statusCode;
        const body = e.responseBody ?? e.data ?? e.cause?.responseBody;
        const isApiCallError =
            e.name === 'AI_APICallError' || e.name === 'APICallError';

        if (status === undefined && !isApiCallError && body === undefined) {
            return undefined;
        }
        return { status, body, message: e.message ?? e.cause?.message };
    }

    private extractProviderMessage(data: unknown): string | undefined {
        if (!data) return undefined;

        // Some providers return a plain string body
        if (typeof data === 'string') {
            const trimmed = data.trim();
            return trimmed.length > 0 && trimmed.length < 500
                ? trimmed
                : undefined;
        }

        if (typeof data !== 'object') return undefined;
        const d = data as Record<string, unknown>;

        // OpenAI / Anthropic / Google / OpenRouter:  { error: { message, ... } }
        const errorField = d.error;
        if (errorField && typeof errorField === 'object') {
            const inner = errorField as Record<string, unknown>;
            if (typeof inner.message === 'string' && inner.message.trim()) {
                return inner.message.trim();
            }
        }
        // Some OpenAI-compatible servers:  { error: "plain string" }
        if (typeof errorField === 'string' && errorField.trim()) {
            return errorField.trim();
        }

        // Fallback: top-level message
        if (typeof d.message === 'string' && d.message.trim()) {
            return d.message.trim();
        }

        // Gemini's google.rpc.Status shape: { error: { details: [...] } }
        if (
            errorField &&
            typeof errorField === 'object' &&
            Array.isArray((errorField as any).details)
        ) {
            const first = (errorField as any).details[0];
            if (first?.reason && typeof first.reason === 'string') {
                return first.reason;
            }
        }

        return undefined;
    }
}
