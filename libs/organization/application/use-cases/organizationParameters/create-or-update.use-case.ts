import { hasEmailProof } from '@libs/identity/domain/user/email-proof';
import { byokAuthKind } from '@libs/llm/slot-auth';
import { decrypt, encrypt } from '@libs/common/utils/crypto';
import {
    isByokConfig,
    BYOK_SECRET_SETTINGS,
    type BYOKConfig,
    type BYOKCredential,
} from '@libs/llm/byok-config';
import { validateByokConfigRefs } from '@libs/llm/validate-byok-config-refs';
import { BYOKProvider } from '@libs/llm/model-providers';
import { isPlatformFundedProvider } from '@libs/llm/platform-funded-provider';
import { isProviderAvailableHere } from '@libs/core/infrastructure/services/providers/kodus-provider-availability';
import {
    KODUS_PROVIDER_GATE_TOKEN,
    KODUS_PROVIDER_NOT_ENABLED_MESSAGE,
    KodusProviderGate,
} from '@libs/core/infrastructure/services/providers/kodus-provider-gate.service';
import { assertSafeOpenAICompatibleUrl } from './test-byok-connection.use-case';
import { bedrockRegion } from '@libs/llm/providers/bedrock/region';
import { assertVertexServiceAccountKey } from '@libs/llm/providers/vertex/credential-type';
import { vertexLocation } from '@libs/llm/providers/vertex/location';
import { describeProtocolMismatch } from '@libs/llm/base-url-hygiene';
import {
    CustomHeaderValidationError,
    validateCustomHeaders,
} from '@libs/llm/custom-headers';
import { OrganizationParametersKey } from '@libs/core/domain/enums';
import { IUseCase } from '@libs/core/domain/interfaces/use-case.interface';
import { OrganizationAndTeamData } from '@libs/core/infrastructure/config/types/general/organizationAndTeamData';
import { createLogger } from '@libs/core/log/logger';
import {
    IOrganizationParametersService,
    ORGANIZATION_PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/organizationParameters/contracts/organizationParameters.service.contract';
import { OrganizationParametersEntity } from '@libs/organization/domain/organizationParameters/entities/organizationParameters.entity';
import {
    IParametersService,
    PARAMETERS_SERVICE_TOKEN,
} from '@libs/organization/domain/parameters/contracts/parameters.service.contract';
import {
    ITeamService,
    TEAM_SERVICE_TOKEN,
} from '@libs/organization/domain/team/contracts/team.service.contract';
import { ParametersKey } from '@libs/core/domain/enums/parameters-key.enum';
import { ultraModeScopes } from '@libs/code-review/domain/review-mode';
import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { normalizeModelId } from '@libs/ee/ultra-review/ultra-merge-ranking';
import { UltraReviewGate } from '@libs/ee/ultra-review/ultra-review-gate';
import { ULTRA_MODELS_NOT_ENABLED_MESSAGE } from '@libs/ee/ultra-review/ultra-review-messages';
import {
    BadRequestException,
    ForbiddenException,
    HttpException,
    Inject,
    Injectable,
    Optional,
} from '@nestjs/common';
import { REQUEST } from '@nestjs/core';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { UserRequest } from '@libs/core/infrastructure/config/types/http/user-request.type';
import { AuditLogEvents } from '@libs/ee/codeReviewSettingsLog/events/audit-log.events';
import { ActionType } from '@libs/core/infrastructure/config/types/general/codeReviewSettingsLog.type';
import { environment } from '@libs/ee/configs/environment';
import { isPublicEmailDomain } from '@libs/ee/sso/utils/sso-domain-rules.util';
import { extractEmailDomain } from '@libs/identity/domain/email-address';
import { isEmailDeliveryConfigured } from '@libs/notifications/infrastructure/adapters/email-providers/email-delivery';
import { TelemetryService } from '@libs/telemetry/application/services/telemetry.service';

const AUDITABLE_KEYS = new Set([
    OrganizationParametersKey.AUTO_JOIN_CONFIG,
    OrganizationParametersKey.TIMEZONE_CONFIG,
    OrganizationParametersKey.COCKPIT_METRICS_VISIBILITY,
    OrganizationParametersKey.REVIEW_COMMAND_MODES_CONFIG,
]);

@Injectable()
export class CreateOrUpdateOrganizationParametersUseCase implements IUseCase {
    private readonly logger = createLogger(
        CreateOrUpdateOrganizationParametersUseCase.name,
    );
    constructor(
        @Inject(ORGANIZATION_PARAMETERS_SERVICE_TOKEN)
        private readonly organizationParametersService: IOrganizationParametersService,

        @Inject(REQUEST)
        private readonly request: UserRequest,

        private readonly eventEmitter: EventEmitter2,
        private readonly telemetry: TelemetryService,
        // Last, so positional construction in specs stays valid.
        @Optional()
        @Inject(KODUS_PROVIDER_GATE_TOKEN)
        private readonly kodusGate?: KodusProviderGate,
        @Optional()
        @Inject(PARAMETERS_SERVICE_TOKEN)
        private readonly parametersService?: IParametersService,
        @Optional()
        @Inject(TEAM_SERVICE_TOKEN)
        private readonly teamService?: ITeamService,
        // Without it no Ultra models are saved: Ultra is in alpha.
        @Optional()
        private readonly ultraReviewGate?: UltraReviewGate,
    ) {}

    async execute(
        organizationParametersKey: OrganizationParametersKey,
        configValue: any,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<OrganizationParametersEntity | boolean> {
        try {
            let processedConfigValue = configValue;
            if (
                organizationParametersKey ===
                OrganizationParametersKey.BYOK_CONFIG
            ) {
                return await this.saveByokConfig(
                    organizationParametersKey,
                    configValue,
                    organizationAndTeamData,
                );
            }

            let previousValue: any = null;
            if (AUDITABLE_KEYS.has(organizationParametersKey)) {
                const existing =
                    await this.organizationParametersService.findByKey(
                        organizationParametersKey,
                        organizationAndTeamData,
                    );
                previousValue = existing?.configValue ?? null;
            }

            if (
                organizationParametersKey ===
                OrganizationParametersKey.AUTO_JOIN_CONFIG
            ) {
                assertAutoJoinShape(processedConfigValue);
                this.assertAutoJoinDomainsAreTheRequesters(
                    processedConfigValue,
                    previousValue,
                );
                processedConfigValue =
                    normalizeAutoJoinDomains(processedConfigValue);
            }

            const result =
                await this.organizationParametersService.createOrUpdateConfig(
                    organizationParametersKey,
                    processedConfigValue,
                    organizationAndTeamData,
                );

            if (AUDITABLE_KEYS.has(organizationParametersKey)) {
                this.eventEmitter.emit(AuditLogEvents.ORG_SETTINGS, {
                    organizationAndTeamData,
                    userInfo: {
                        userId: this.request.user?.uuid,
                        userEmail: this.request.user?.email,
                    },
                    actionType: ActionType.EDIT,
                    settingKey: organizationParametersKey,
                    previousValue,
                    currentValue: processedConfigValue,
                });
            }

            return result;
        } catch (error) {
            // Preserve mapped HTTP errors (e.g. the 4xx BadRequestException the
            // v2 referential-integrity gate throws) — wrapping them in a generic
            // Error would collapse them to a 500 and drop the collected messages.
            if (error instanceof HttpException) {
                throw error;
            }

            this.logger.error({
                message: 'Error creating or updating organization parameters',
                context: CreateOrUpdateOrganizationParametersUseCase.name,
                error: error,
                metadata: {
                    organizationParametersKey,
                    // NEVER log the raw configValue: for BYOK it is the client's
                    // credential blob (apiKey / aws* secrets). Defense-in-depth on
                    // top of the logger's key redaction — the raw blob must not
                    // reach the log path at all.
                    organizationAndTeamData,
                },
            });
            throw new Error(
                'Error creating or updating organization parameters',
                { cause: error },
            );
        }
    }

    /**
     * Auto-join offers this organization to everyone who signs up with one of
     * its domains. Same rule as the web: a domain added now must be the
     * requester's own email domain, and the requester must have a verified
     * email when adding domains or enabling auto-join under cloud mode or
     * configured email delivery. Domains already saved stay (another admin
     * may have added theirs).
     */
    private assertAutoJoinDomainsAreTheRequesters(
        configValue: any,
        previousValue: any,
    ): void {
        if (
            configValue?.domains !== undefined &&
            (!Array.isArray(configValue.domains) ||
                configValue.domains.some((d: unknown) => typeof d !== 'string'))
        ) {
            throw new BadRequestException(
                'Auto-join domains must be a list of strings',
            );
        }

        // System callers (no HTTP user) are trusted.
        if (!this.request?.user) {
            return;
        }

        const saved = new Set(normalizeDomains(previousValue?.domains));
        const nextDomains = normalizeDomains(configValue?.domains);
        const added = nextDomains.filter((d) => !saved.has(d));

        if (added.length > 0) {
            const requesterDomain = extractEmailDomain(this.request.user.email);

            if (added.some((d) => !requesterDomain || d !== requesterDomain)) {
                throw new ForbiddenException(
                    'Auto-join can only be opened to your own email domain',
                );
            }
        }

        const enablingWithDomains =
            configValue?.enabled === true &&
            previousValue?.enabled !== true &&
            nextDomains.length > 0;

        // A shared mailbox provider is no company's domain: opened to it,
        // auto-join would take in everyone who signs up there. Same rule as
        // the web, with the list SSO uses.
        const publicDomain = (enablingWithDomains ? nextDomains : added).find(
            isPublicEmailDomain,
        );
        if (publicDomain) {
            throw new BadRequestException(
                `Auto-join cannot be opened to ${publicDomain}, a public email provider`,
            );
        }

        if (
            (added.length > 0 || enablingWithDomains) &&
            (environment.API_CLOUD_MODE || isEmailDeliveryConfigured()) &&
            !hasEmailProof(this.request.user, true, {
                ssoDomainsProven: environment.API_CLOUD_MODE,
            })
        ) {
            throw new ForbiddenException(
                'Verify your email address before enabling or adding an auto-join domain',
            );
        }
    }

    /**
     * Ultra review is in alpha: an organization outside it cannot pick Ultra
     * models. Only a save that changes them to a non-empty set is checked, so
     * clearing them, or any unrelated edit, still saves.
     */
    private async assertUltraModelsAllowed(
        next: BYOKConfig,
        previous: BYOKConfig | undefined,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<void> {
        const ids = (config: BYOKConfig | undefined) =>
            [...new Set((config?.routing?.ultraModelIds ?? []).filter(Boolean))]
                .sort()
                .join();
        const picked = ids(next);
        if (!picked || picked === ids(previous)) return;
        if (
            (await this.ultraReviewGate?.isEnabledFor(
                organizationAndTeamData.organizationId,
            )) === true
        ) {
            return;
        }
        throw new BadRequestException(ULTRA_MODELS_NOT_ENABLED_MESSAGE);
    }

    /**
     * The Ultra trio cannot stop being three different models while a review
     * mode of any team, at any scope, is Ultra: those reviews would all be
     * refused. Change the mode first. Only a save that breaks a set trio is
     * checked, so an unrelated edit never trips over it; a read that fails
     * refuses the save rather than passing unchecked.
     */
    private async assertUltraTrioKeptWhileInUse(
        next: BYOKConfig,
        previous: BYOKConfig | undefined,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<void> {
        // Three different models, counted as the review counts them: one
        // model through two providers is one.
        const isSet = (config: BYOKConfig | undefined) => {
            const picked = (config?.routing?.ultraModelIds ?? []).filter(
                Boolean,
            );
            const modelById = new Map(
                (config?.models ?? []).map((m) => [m?.id, m?.model]),
            );
            const models = picked.map((id) => {
                const model = modelById.get(id);
                return model ? normalizeModelId(model) : id;
            });
            return picked.length === 3 && new Set(models).size === 3;
        };
        if (
            !isSet(previous) ||
            isSet(next) ||
            !this.parametersService ||
            !this.teamService
        ) {
            return;
        }
        const organizationId = organizationAndTeamData.organizationId;
        // Active teams only: a removed team's settings cannot be opened to
        // change its mode, so it must not hold the trio.
        const teams = await this.teamService.find(
            { organization: { uuid: organizationId } },
            [STATUS.ACTIVE],
        );
        // One read at a time: an org's teams are few, and a failed read
        // refuses the save rather than passing unchecked.
        const scopes: string[] = [];
        for (const team of teams) {
            const stored = await this.parametersService.findByKey(
                ParametersKey.CODE_REVIEW_CONFIG,
                { organizationId, teamId: team.uuid },
            );
            for (const scope of ultraModeScopes(stored?.configValue)) {
                scopes.push(
                    teams.length > 1
                        ? `${scope} of team "${team.name}"`
                        : scope,
                );
            }
        }
        if (scopes.length) {
            throw new BadRequestException(
                `Ultra review is the review mode in ${scopes.join('; ')}. ` +
                    'Keep three different Ultra models, or change that mode first.',
            );
        }
    }

    private async saveByokConfig(
        organizationParametersKey: OrganizationParametersKey,
        configValue: any,
        organizationAndTeamData: OrganizationAndTeamData,
    ): Promise<boolean> {
        // Write-time referential integrity for the untyped config blob (RFC §13.8):
        // the DTO is `configValue: any`, so this is the ONLY server-side schema
        // gate. Reject a dangling model.credentialId / routing ref BEFORE persist
        // (never silently drop). Legacy configs are a no-op pass.
        if (isByokConfig(configValue)) {
            const refCheck = validateByokConfigRefs(configValue);
            if (!refCheck.valid) {
                throw new BadRequestException({
                    message:
                        'Invalid BYOK configuration: unresolved model/routing references',
                    errors: refCheck.errors,
                });
            }

            this.assertParsableReasoningOverrides(configValue);
        }

        const getConfigValue =
            await this.organizationParametersService.findByKey(
                organizationParametersKey,
                organizationAndTeamData,
            );

        const existingConfig = getConfigValue?.configValue as
            BYOKConfig | undefined;

        if (isByokConfig(configValue)) {
            // SSRF guard: a credential's baseURL is user-controlled and the
            // server makes outbound LLM calls to it at review time. The
            // test-connection probe validates it, but a save can set/change it
            // WITHOUT probing (or via a direct API call), so the runtime target
            // would otherwise never be checked.
            //
            // Runs AFTER the existing config is loaded so it can validate only
            // what CHANGED. Validating every stored credential on every write
            // meant an org whose baseURL predates this rule (a real one still
            // points at http://localhost:11434) could no longer save ANY BYOK
            // change at all — not even switching model — because an untouched
            // field failed a rule it was saved before. An unchanged value is
            // already-persisted state, not a new outbound target; a changed or
            // new one is still validated in full, so nothing can slip in.
            await this.assertSafeByokBaseURLs(
                configValue,
                isByokConfig(existingConfig) ? existingConfig : undefined,
            );
            // Private alpha: a new `kodus` credential needs the org on the flag.
            await this.assertKodusProviderAllowed(
                configValue as BYOKConfig,
                isByokConfig(existingConfig) ? existingConfig : undefined,
            );
            await this.assertUltraModelsAllowed(
                configValue as BYOKConfig,
                isByokConfig(existingConfig) ? existingConfig : undefined,
                organizationAndTeamData,
            );
            await this.assertUltraTrioKeptWhileInUse(
                configValue as BYOKConfig,
                isByokConfig(existingConfig) ? existingConfig : undefined,
                organizationAndTeamData,
            );
        }

        const processedConfigValue = this.encryptByokConfigApiKey(
            configValue,
            existingConfig,
        );

        // The front-end fully drives the untyped config blob, so a write is the
        // complete intended config — use it verbatim (04b-06: encrypt now rejects
        // any non-v2 shape, so there is no legacy partial-save merge to preserve).
        const mergedConfigValue = processedConfigValue;

        const result =
            await this.organizationParametersService.createOrUpdateConfig(
                organizationParametersKey,
                mergedConfigValue,
                organizationAndTeamData,
            );

        this.eventEmitter.emit(AuditLogEvents.ORG_SETTINGS, {
            organizationAndTeamData,
            userInfo: {
                userId: this.request.user?.uuid,
                userEmail: this.request.user?.email,
            },
            actionType: ActionType.EDIT,
            settingKey: organizationParametersKey,
            previousValue: existingConfig ?? null,
            currentValue: mergedConfigValue,
        });

        if (result) {
            // Every org setting, named by its key. BYOK gets the richer
            // event below; this is what makes a new toggle visible in
            // analytics without another method here.
            void this.telemetry.organizationSettingsUpdated({
                organizationId: organizationAndTeamData.organizationId,
                teamId: organizationAndTeamData.teamId,
                actorUserId: this.request.user?.uuid,
                settingKey: organizationParametersKey,
            });
        }

        if (result && this.request.user?.uuid) {
            const telemetryMeta =
                this.describeByokForTelemetry(mergedConfigValue);
            void this.telemetry.byokConfigured({
                userId: this.request.user.uuid,
                organizationId: organizationAndTeamData.organizationId,
                provider: telemetryMeta.provider,
                slot: telemetryMeta.slot,
            });
        }

        return !!result;
    }

    /**
     * SSRF guard for the SAVE path: validate each NEW or CHANGED credential's
     * user-provided `settings.baseURL` the same way the test-connection probe
     * does (https + publicly-resolvable host, no private/reserved IP, and no
     * endpoint path baked into the base). Only openai/anthropic-compatible
     * credentials carry a baseURL; providers that hardcode their endpoint
     * (vertex, bedrock) have none and are skipped. An empty baseURL (a key-only
     * connect that resolves the brand's curated default at runtime) has nothing
     * to check.
     *
     * A value identical to the stored one is skipped ON PURPOSE. It cannot be
     * used to introduce anything: the only value that skips is one already
     * persisted, so the escape hatch admits no new outbound target — it only
     * stops a legacy value from bricking every future write for that org.
     */
    private async assertSafeByokBaseURLs(
        config: BYOKConfig,
        existing?: BYOKConfig,
    ): Promise<void> {
        const previous = new Map<string, string>();
        for (const cred of existing?.credentials ?? []) {
            const url = cred?.settings?.baseURL;
            if (typeof url === 'string' && url.trim()) {
                // Keyed by credential id when there is one, else by provider —
                // the same matching `encryptV2ByokConfig` uses to carry a kept
                // secret forward, so "unchanged" means the same thing in both.
                previous.set(
                    String(cred?.id ?? cred?.provider ?? ''),
                    url.trim(),
                );
            }
        }

        for (const cred of config.credentials ?? []) {
            // Bedrock builds its host from the region (providers/bedrock/region.ts).
            const awsRegion = (cred?.settings as { awsRegion?: unknown })
                ?.awsRegion;
            if (
                cred?.provider === 'amazon_bedrock' &&
                typeof awsRegion === 'string' &&
                awsRegion.trim()
            ) {
                try {
                    bedrockRegion(awsRegion);
                } catch (err) {
                    throw new BadRequestException((err as Error).message);
                }
            }
            // Vertex builds its host from the location (providers/vertex/location.ts).
            const location = (cred?.settings as { vertexLocation?: unknown })
                ?.vertexLocation;
            if (
                cred?.provider === 'google_vertex' &&
                typeof location === 'string' &&
                location.trim()
            ) {
                try {
                    vertexLocation(location);
                } catch (err) {
                    throw new BadRequestException((err as Error).message);
                }
            }
            // A new Vertex key reaches google-auth-library, which follows the
            // key's own URLs for anything but a service account.
            if (
                cred?.provider === 'google_vertex' &&
                typeof cred.apiKey === 'string' &&
                cred.apiKey.trim()
            ) {
                try {
                    assertVertexServiceAccountKey(cred.apiKey);
                } catch (err) {
                    throw new BadRequestException((err as Error).message);
                }
            }
            const baseURL = cred?.settings?.baseURL;
            if (typeof baseURL !== 'string' || !baseURL.trim()) continue;
            const key = String(cred?.id ?? cred?.provider ?? '');
            if (previous.get(key) === baseURL.trim()) continue; // untouched
            // A base URL naming the wrong PROTOCOL for its provider is valid on
            // its own and dead in combination — one production slot stores
            // `.../anthropic` under `openai_compatible` and dials a route that
            // exists nowhere. Rejected rather than repaired: the correct URL is
            // not derivable, since the user meant either a different provider or
            // a different path.
            const mismatch = describeProtocolMismatch(
                String(cred?.provider ?? ''),
                baseURL.trim(),
            );
            if (mismatch) {
                throw new BadRequestException({
                    message: 'Invalid BYOK configuration: base URL mismatch',
                    errors: [mismatch],
                });
            }
            await assertSafeOpenAICompatibleUrl(baseURL.trim());
        }
    }

    /**
     * A per-model `reasoningConfigOverride` is free-form JSON the user pastes in
     * the Advanced panel. `buildProviderOptions` parses it inside a try/catch and
     * FALLS BACK to the effort preset when it doesn't parse — which is the right
     * runtime posture (a typo must not break every review) but makes a typo
     * invisible: two production orgs are running with a trailing comma in theirs,
     * convinced they enabled `reasoning_effort: max`, and have never been told.
     *
     * Save time is where the user is looking, so reject it here.
     */
    private assertParsableReasoningOverrides(config: BYOKConfig): void {
        const errors: string[] = [];
        for (const model of config.models ?? []) {
            const override = (model as any)?.reasoningConfigOverride;
            if (typeof override !== 'string' || !override.trim()) continue;
            try {
                const parsed = JSON.parse(override);
                if (
                    !parsed ||
                    typeof parsed !== 'object' ||
                    Array.isArray(parsed)
                ) {
                    errors.push(
                        `Model "${(model as any)?.model ?? (model as any)?.id}": the reasoning override must be a JSON object.`,
                    );
                }
            } catch (err) {
                errors.push(
                    `Model "${(model as any)?.model ?? (model as any)?.id}": the reasoning override is not valid JSON (${(err as Error).message}).`,
                );
            }
        }
        if (errors.length) {
            throw new BadRequestException({
                message:
                    'Invalid BYOK configuration: unparsable reasoning override',
                errors,
            });
        }
    }

    private encryptByokConfigApiKey(
        configValue: any,
        existingConfig?: BYOKConfig,
    ): BYOKConfig {
        if (!configValue || typeof configValue !== 'object') {
            throw new Error('Invalid BYOK config value');
        }

        // v2-only (04b-06 — the legacy {main,fallback} encrypt path is GONE).
        // Secrets live per-credential (credentials[].apiKey + aws* in settings),
        // NOT in top-level main/fallback. Resolve the prior ciphertext to keep
        // from the matching credentials[] entry (by id, else provider) so a
        // migrated org does not lose its key on a blank/masked resubmit. A non-v2
        // blob is rejected: v2 is the only accepted stored shape.
        if (!isByokConfig(configValue)) {
            throw new Error('Invalid BYOK config value: expected v2 shape');
        }
        return this.encryptV2ByokConfig(
            configValue,
            isByokConfig(existingConfig) ? existingConfig : undefined,
        );
    }

    /**
     * Private alpha: a NEW `kodus` credential may only be persisted by an org
     * the gate allows. A credential the org already has keeps saving (so an
     * org that loses the flag can still edit its other providers); the
     * runtime keeps routing existing slots regardless.
     */
    private async assertKodusProviderAllowed(
        next: BYOKConfig,
        existing?: BYOKConfig,
    ): Promise<void> {
        const alreadyConnected = (existing?.credentials ?? []).some((c) =>
            isPlatformFundedProvider(c?.provider),
        );
        const wantsKodus = (next?.credentials ?? []).some(
            (c) => !c?.managed && isPlatformFundedProvider(c?.provider),
        );
        // Connecting the provider is what the alpha gates; an org that has it
        // connected keeps saving its config (and there is only ever one Kodus
        // credential per org — the connect flow reuses it).
        if (!wantsKodus || alreadyConnected) return;
        const organizationId = this.request?.user?.organization?.uuid;
        if (!(await this.kodusGate?.isEnabledFor(organizationId))) {
            this.logger.warn({
                message:
                    'Refused to connect the Kodus provider: org outside the private alpha',
                context: CreateOrUpdateOrganizationParametersUseCase.name,
                metadata: { organizationId, provider: 'kodus' },
            });
            throw new BadRequestException(KODUS_PROVIDER_NOT_ENABLED_MESSAGE);
        }
    }

    /**
     * v2 encrypt/keep. For each incoming credential, encrypt/keep its secret
     * fields against the matching prior credential (matched by `id`, else by
     * `provider`) on the same endpoint: a blank/empty field keeps the prior
     * ciphertext, a real value is encrypt()'d, and the `••••` mask is NEVER encrypted (encryptOrKeep).
     * models[] / routing / version pass through untouched — field-level encrypt
     * only, no re-encryption of untouched ciphertext.
     */
    private encryptV2ByokConfig(
        next: BYOKConfig,
        existing?: BYOKConfig,
    ): BYOKConfig {
        const existingById = new Map<string, BYOKCredential>();
        // Provider → the org's ONLY credential for it, or `null` once a second
        // one appears. The provider fallback exists for blobs saved before
        // credential ids were stable; with two credentials of one provider —
        // two OpenAI-compatible gateways, say — "the first one" is a coin
        // flip, and keeping its ciphertext would hand one gateway the other's
        // key. Ambiguous means no prior: a blank secret then fails the auth
        // check below instead of silently borrowing a neighbour's.
        const existingByProvider = new Map<string, BYOKCredential | null>();
        for (const cred of existing?.credentials ?? []) {
            if (!cred) continue;
            if (cred.id) existingById.set(cred.id, cred);
            if (cred.provider) {
                existingByProvider.set(
                    cred.provider,
                    existingByProvider.has(cred.provider) ? null : cred,
                );
            }
        }

        const credentials = (next.credentials ?? []).map((cred) => {
            // A managed credential carries NO secret of its own — the runtime
            // resolves the Kodus-funded key from env. Skip the encrypt/keep +
            // auth pass entirely: the provider-based `prior` fallback below would
            // otherwise hand it a NON-managed credential's ciphertext, storing a
            // contradictory `managed: true` + stale key. Force apiKey undefined.
            if (cred?.managed) {
                // Defense-in-depth: this path skips encryptCredentialSecrets, so
                // strip any BYOK_SECRET_SETTINGS (aws*) a caller may have attached
                // — otherwise a plaintext secret would be persisted unencrypted on
                // a credential that is supposed to carry none. Non-secret settings
                // (baseURL, vertexLocation) are preserved.
                const managed = { ...cred, apiKey: undefined };
                if (managed.settings && typeof managed.settings === 'object') {
                    const cleaned = {
                        ...(managed.settings as Record<string, unknown>),
                    };
                    for (const field of BYOK_SECRET_SETTINGS) {
                        delete cleaned[field];
                    }
                    delete cleaned.customHeaders;
                    managed.settings = cleaned;
                }
                return managed;
            }
            const byId = existingById.get(cred.id);
            // A stored key only stays with the endpoint it was saved for.
            // Repointing a credential — or a new one on another endpoint
            // borrowing by provider — needs its key typed again; a blank
            // field would otherwise send the old key to the new host.
            const candidate =
                byId ?? existingByProvider.get(cred.provider) ?? undefined;
            const prior =
                candidate && sameEndpoint(cred, candidate)
                    ? candidate
                    : undefined;
            if (candidate && !prior) {
                this.logger.warn({
                    message:
                        'BYOK save: refused to reuse a stored key across endpoints',
                    context: CreateOrUpdateOrganizationParametersUseCase.name,
                    metadata: {
                        organizationId: this.request?.user?.organization?.uuid,
                        provider: cred.provider,
                        credentialId: cred.id,
                        priorCredentialId: candidate.id,
                        matchedBy: byId ? 'id' : 'provider',
                        host: hostOf(credentialBaseURL(cred)),
                        priorHost: hostOf(credentialBaseURL(candidate)),
                    },
                });
            }
            const encrypted = this.encryptCredentialSecrets(cred, prior);
            // Auth-path integrity: after encrypt/keep, a non-managed credential
            // must carry a usable secret (a kept ciphertext counts). Bedrock
            // accepts a bearer token OR IAM (access key + secret); every other
            // provider requires an apiKey. Guards against persisting a keyless
            // BYOK credential the runtime can't use.
            this.validateCredentialAuth(encrypted);
            return encrypted;
        });

        return {
            ...next,
            credentials,
        };
    }

    /**
     * Encrypt/keep the secret fields of a single v2 credential. `apiKey` lives at
     * the top level; the Bedrock aws* secrets live under `settings`. Each field
     * follows the same encryptOrKeep contract (keep on EMPTY, never encrypt the
     * mask). Non-secret settings (baseURL, vertexLocation, awsRegion, …) pass
     * through verbatim. A managed credential (no key) stays keyless.
     */
    private encryptCredentialSecrets(
        next: BYOKCredential,
        existing?: BYOKCredential,
    ): BYOKCredential {
        const result: BYOKCredential = { ...next };

        const apiKey = this.encryptOrKeep(next.apiKey, existing?.apiKey);
        if (apiKey !== undefined) {
            result.apiKey = apiKey;
        } else {
            delete result.apiKey;
        }

        const nextSettings = next.settings;
        const existingSettings = existing?.settings;
        if (nextSettings || existingSettings) {
            const settings: Record<string, unknown> = {
                ...(nextSettings ?? {}),
            };
            for (const field of BYOK_SECRET_SETTINGS) {
                const kept = this.encryptOrKeep(
                    typeof nextSettings?.[field] === 'string'
                        ? (nextSettings[field] as string)
                        : undefined,
                    typeof existingSettings?.[field] === 'string'
                        ? (existingSettings[field] as string)
                        : undefined,
                );
                if (kept !== undefined) {
                    settings[field] = kept;
                } else {
                    delete settings[field];
                }
            }
            const customHeaders = this.encryptOrKeepCustomHeaders(
                nextSettings?.customHeaders,
                existingSettings?.customHeaders,
            );
            if (customHeaders !== undefined) {
                settings.customHeaders = customHeaders;
            } else {
                delete settings.customHeaders;
            }
            result.settings = settings;
        }

        return result;
    }

    /**
     * Reject a non-managed credential that carries no usable secret after the
     * encrypt/keep pass. Bedrock is satisfied by a bearer token OR IAM (access
     * key id + secret access key); every other provider needs an `apiKey`. A
     * kept ciphertext (partial edit) counts as present, so this only fires on a
     * genuinely keyless save. Managed credentials use platform keys and skip.
     */
    private validateCredentialAuth(cred: BYOKCredential): void {
        if (cred?.managed) {
            return;
        }
        // Platform-funded (`kodus`): no secret by design — Kodus's own upstream
        // key is read at build time. Cloud-only, so a self-hosted save of one
        // is refused here rather than persisted as a credential nothing can run.
        if (isPlatformFundedProvider(cred?.provider)) {
            if (!isProviderAvailableHere(cred.provider)) {
                throw new BadRequestException(
                    'The Kodus provider is only available on Kodus Cloud',
                );
            }
            return;
        }
        const settings = (cred?.settings ?? {}) as Record<string, unknown>;

        const auth = byokAuthKind(cred?.provider, {
            ...settings,
            apiKey: cred?.apiKey,
        });
        if (cred?.provider === BYOKProvider.AMAZON_BEDROCK) {
            if (!auth) {
                throw new BadRequestException(
                    'Bedrock BYOK credential requires either awsBearerToken or awsAccessKeyId + awsSecretAccessKey',
                );
            }
            return;
        }

        if (!auth) {
            throw new BadRequestException(
                `apiKey is required for the ${cred?.provider ?? 'unknown'} BYOK credential`,
            );
        }
    }

    /**
     * Provider + slot for the byok_configured telemetry event. v2-only (04b-06 —
     * the legacy main/fallback read is GONE): the "main" is the routing default
     * model's credential (else the first model's). A non-config blob reports no
     * provider (it is rejected upstream at encrypt time).
     */
    private describeByokForTelemetry(config: BYOKConfig): {
        provider?: string;
        slot: 'main' | 'fallback';
    } {
        if (isByokConfig(config)) {
            const models = config.models ?? [];
            const creds = new Map(
                (config.credentials ?? [])
                    .filter((c) => c && c.id)
                    .map((c) => [c.id, c]),
            );
            const mainModel =
                (config.routing?.defaultModelId &&
                    models.find(
                        (m) => m?.id === config.routing?.defaultModelId,
                    )) ||
                models[0];
            const provider = mainModel
                ? creds.get(mainModel.credentialId)?.provider
                : undefined;
            return { provider, slot: 'main' };
        }
        return { provider: undefined, slot: 'main' };
    }

    private encryptOrKeepCustomHeaders(
        incoming: unknown,
        existing: unknown,
    ): Record<string, string> | undefined {
        const existingMap =
            existing && typeof existing === 'object' && !Array.isArray(existing)
                ? (existing as Record<string, unknown>)
                : undefined;

        const existingByLower = new Map<string, string>();
        if (existingMap) {
            for (const [k, v] of Object.entries(existingMap)) {
                if (typeof v === 'string' && v) {
                    existingByLower.set(k.toLowerCase(), v);
                }
            }
        }

        // Absent field: preserve existing ciphertext map unchanged (partial edit).
        if (incoming === undefined) {
            if (!existingMap) return undefined;
            const preserved: Record<string, string> = {};
            for (const [k, v] of Object.entries(existingMap)) {
                if (typeof v === 'string' && v) preserved[k] = v;
            }
            return Object.keys(preserved).length > 0 ? preserved : undefined;
        }

        // Explicit null: clear all custom headers.
        if (incoming === null) {
            return undefined;
        }

        if (
            typeof incoming !== 'object' ||
            Array.isArray(incoming) ||
            Object.getPrototypeOf(incoming) !== Object.prototype
        ) {
            throw new BadRequestException(
                'customHeaders must be a plain JSON object mapping header names to string values.',
            );
        }

        const entries = Object.entries(incoming as Record<string, unknown>);
        if (entries.length === 0) {
            return undefined;
        }

        const validationInput: Record<string, unknown> = {};
        const keptCipherByName = new Map<string, string>();
        const newPlainByName = new Map<string, string>();

        for (const [name, rawValue] of entries) {
            if (typeof rawValue === 'string') {
                const trimmed = rawValue.trim();
                const isKeep = !trimmed || this.isMaskedSecret(trimmed);
                if (isKeep) {
                    const existingCipher =
                        typeof existingMap?.[name] === 'string' &&
                        (existingMap[name] as string)
                            ? (existingMap[name] as string)
                            : existingByLower.get(name.toLowerCase());
                    if (!existingCipher) {
                        throw new BadRequestException(
                            `Custom header "${name}" cannot be empty.`,
                        );
                    }
                    keptCipherByName.set(name, existingCipher);
                    // Decrypt in-memory only so validateCustomHeaders enforces the
                    // exact combined byte limit across preserved + new values.
                    try {
                        validationInput[name] = decrypt(existingCipher);
                    } catch {
                        throw new BadRequestException(
                            `Custom header "${name}" could not be preserved; re-enter its value.`,
                        );
                    }
                    continue;
                }
            }
            validationInput[name] = rawValue;
            if (typeof rawValue === 'string') {
                newPlainByName.set(name, rawValue.trim());
            }
        }

        let validated: Record<string, string>;
        try {
            validated = validateCustomHeaders(validationInput);
        } catch (err) {
            if (err instanceof CustomHeaderValidationError) {
                throw new BadRequestException(err.message);
            }
            throw err;
        }

        const out: Record<string, string> = {};
        for (const name of Object.keys(validated)) {
            const keptCipher = keptCipherByName.get(name);
            if (keptCipher) {
                out[name] = keptCipher;
            } else {
                const plain = newPlainByName.get(name) ?? validated[name];
                out[name] = encrypt(plain);
            }
        }
        return Object.keys(out).length > 0 ? out : undefined;
    }

    private encryptOrKeep(
        incoming: string | undefined,
        existing: string | undefined,
    ): string | undefined {
        const trimmed = incoming?.trim();
        // Keep the existing ciphertext on an EMPTY field (the front sends blank
        // for an unchanged key) OR when the incoming value is the `••••` display
        // mask echoed back — the mask must NEVER be encrypted as a real key
        // (RESEARCH Pitfall 3 / T-04-03-01). Only a real non-empty value
        // replaces the ciphertext.
        if (!trimmed || this.isMaskedSecret(trimmed)) return existing;
        return encrypt(trimmed);
    }

    /**
     * A masked secret echoed back by a client must NEVER be encrypted as if it
     * were a real key — doing so silently destroys the stored credential. Two
     * mask shapes exist:
     *  - the client UI mask: a run of U+2022 bullets (`••••`);
     *  - the SERVER display mask emitted by find-by-key's maskApiKey:
     *    `firstTwo...lastThree` (two chars + three dots + three chars, e.g.
     *    `sk...def`) — a round-tripped read must be treated as "unchanged".
     * Neither shape appears in a real provider key.
     */
    private isMaskedSecret(value: string): boolean {
        if (value.includes('•')) return true;
        // Server dotted mask: exactly first2 + '...' + last3 (see maskApiKey).
        return /^.{2}\.{3}.{3}$/.test(value);
    }
}

const credentialBaseURL = (cred: BYOKCredential): string | undefined => {
    const value = (cred.settings as Record<string, unknown> | undefined)
        ?.baseURL;
    return typeof value === 'string' ? value : undefined;
};

/** No endpoint on either side counts as the provider's default. */
const sameEndpoint = (next: BYOKCredential, prior: BYOKCredential): boolean =>
    normalizeEndpoint(credentialBaseURL(next)) ===
    normalizeEndpoint(credentialBaseURL(prior));

/** Scheme and host compare without case (URL lowercases them), and a
 *  trailing slash is dropped; the path and query keep their case, since a
 *  gateway may route by tenant in the path. */
const normalizeEndpoint = (value?: string): string => {
    const trimmed = (value ?? '').trim();
    if (!URL.canParse(trimmed)) return trimmed;
    const url = new URL(trimmed);
    url.pathname = stripTrailingSlashes(url.pathname);
    return url.href;
};

const stripTrailingSlashes = (value: string): string => {
    let end = value.length;
    while (end > 0 && value[end - 1] === '/') end--;
    return value.slice(0, end);
};

const hostOf = (value?: string): string | undefined =>
    value && URL.canParse(value) ? new URL(value).host : undefined;

function normalizeDomains(domains: unknown): string[] {
    return Array.isArray(domains)
        ? domains.map((d) => String(d).trim().toLowerCase()).filter(Boolean)
        : [];
}

/**
 * The auto-join setting is a switch and a list of domains. Every reader takes
 * `domains` as a list, so a value of another shape is refused here instead of
 * being stored.
 */
function assertAutoJoinShape(configValue: any): void {
    const isSetting =
        configValue !== null &&
        typeof configValue === 'object' &&
        !Array.isArray(configValue);
    const enabled = isSetting ? configValue.enabled : undefined;
    const domains = isSetting ? configValue.domains : undefined;

    const enabledIsSwitch =
        enabled === undefined || typeof enabled === 'boolean';
    const domainsAreList =
        domains === undefined ||
        (Array.isArray(domains) &&
            domains.every((domain) => typeof domain === 'string'));

    if (!isSetting || !enabledIsSwitch || !domainsAreList) {
        throw new BadRequestException(
            'Auto-join takes `enabled` (true or false) and `domains` (a list of domain names)',
        );
    }
}

/**
 * Auto-join domains are stored the way they are matched: trimmed, lower
 * case, without blanks or repeats.
 */
function normalizeAutoJoinDomains(configValue: any): any {
    if (!Array.isArray(configValue?.domains)) {
        return configValue;
    }
    return {
        ...configValue,
        domains: [...new Set(normalizeDomains(configValue.domains))],
    };
}
