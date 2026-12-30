import * as fs from 'node:fs';
import * as path from 'node:path';

import { scanControllers } from './tenant-id-shapes.shared';

/**
 * A handler that takes a team from the client (path, query, body or
 * `organizationAndTeamData`) runs behind a guard that checks the team is of
 * the session's organization. Several lookups downstream filter by team
 * alone, so the check cannot be left to each use case.
 */
const CONTROLLERS = path.resolve(__dirname, '..');

/** Controllers that name a team and are not behind the guard, each with why. */
const OWN_TENANT_CHECK: Record<string, string> = {
    'billingEvents.controller.ts':
        'service call signed by billing; no user session',
    'cli/cli-centralized-config.controller.ts':
        'team comes from the team key or the verified session',
    'cli/cli-config.controller.ts':
        'team comes from the team key or the verified session',
    'cli/cli-kody-rules.controller.ts': 'team comes from the team key',
    'cli/cli-review.controller.ts':
        'team comes from the team key, or is checked against the session in the handler',
    'cli/cli-security-gate.controller.ts':
        'team and organization come from the team key',
    'workflow-queue.controller.ts': 'in no module: not routed',
};

function controllers(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
            return entry.name === '__tests__' ? [] : controllers(full);
        }
        return entry.name.endsWith('.controller.ts') ? [full] : [];
    });
}

describe('controllers that take a team from the client', () => {
    const naming = controllers(CONTROLLERS)
        .map((file) => ({
            name: path.relative(CONTROLLERS, file),
            source: fs.readFileSync(file, 'utf8'),
        }))
        .filter(({ source }) =>
            /\bteamId\b|\borganizationAndTeamData\b/.test(source),
        );

    it('finds them', () => {
        expect(naming.length).toBeGreaterThan(20);
    });

    it.each(naming.map(({ name, source }) => [name, source]))(
        '%s checks the team against the session organization',
        (name, source) => {
            const guarded =
                /@UseGuards\([^)]*\b(TenantScopeGuard|KodyRulesTenantGuard)\b/.test(
                    source,
                );
            expect(guarded || name in OWN_TENANT_CHECK).toBe(true);
        },
    );

    it('lists no controller that is behind the guard or gone', () => {
        const stale = Object.keys(OWN_TENANT_CHECK).filter((name) => {
            const found = naming.find((c) => c.name === name);
            return (
                !found ||
                /@UseGuards\([^)]*\b(TenantScopeGuard|KodyRulesTenantGuard)\b/.test(
                    found.source,
                )
            );
        });
        expect(stale).toEqual([]);
    });
});

/**
 * The same rule, read from the types instead of from the words: every
 * organization or team id a handler declares in its `@Param`, `@Query` or
 * `@Body` (followed through the DTOs) must be in a shape a guard on that
 * handler reads. The guard reads the top level of each source and
 * `organizationAndTeamData`; an id under another name, deeper in the body or
 * in a free-form value is not seen, so each such input is written down here
 * with where it is checked instead.
 */

/** `<source>.<key path>` each guard compares with the session. */
const GUARD_READS: Record<string, string[]> = {
    TenantScopeGuard: ['params', 'query', 'body'].flatMap((source) =>
        ['teamId', 'organizationId', 'organizationAndTeamData'].map(
            (key) => `${source}.${key}`,
        ),
    ),
    CockpitTierGuard: ['query.organizationId'],
};

/** `<handler> <source>.<key path>` checked somewhere else, with where. */
const CHECKED_ELSEWHERE: Record<string, string> = {
    'auth.controller.ts#ssoCallback params.organizationId':
        'no session: names whose SAML settings verify the signed assertion',
    'cockpit.controller.ts#source params.organizationId':
        'no session: @Public() route that never reads a session',
    'codeReviewSettingLog.controller.ts#registerStatusChange body.organizationId':
        'no session: service call signed by billing',
    'codeReviewSettingLog.controller.ts#registerStatusChange body.teamId':
        'no session: service call signed by billing',
    'codeReviewSettingLog.controller.ts#findCodeReviewSettingsLogs query.teamId':
        'the lookup is filtered by the session organization first; the team only narrows it (find-code-review-settings-logs.use-case.ts)',
    'codeReviewSettingLog.controller.ts#searchCodeReviewSettingsLogs body.teamId':
        'the same read as the GET: filtered by the session organization first; the team only narrows it (find-code-review-settings-logs.use-case.ts)',
    'integration.controller.ts#cloneIntegration body.teamIdClone':
        'both teams are compared with the session organization in clone-integration.use-case.ts',
    'user.controller.ts#joinOrganization body.organizationId':
        'the organization to join: join-organization.use-case.ts accepts only one the caller may join',
};

/**
 * Inputs of a handler with a session whose type lists no keys (`any`, a
 * `Record`, an inferred schema): `<handler> <source> <type>`, with what the
 * handler reads from it. Runtime controllers (`runtime/`) resolve the tenant
 * in their own guards and are outside this list.
 */
const FREE_FORM_INPUTS: Record<string, string> = {
    'codeManagement.controller.ts#authIntegrationToken body any':
        'the tenant is read from organizationAndTeamData at the top level (create-integration.use-case.ts)',
    'codeManagement.controller.ts#getRepositories query organizationSelected: any':
        "a filter on the provider's side, not a tenant of this product",
    'customAgents.controller.ts#resolve body knowledge[]: z.infer<typeof knowledgeItemSchema>':
        'schema without a tenant key',
    'customAgents.controller.ts#try body knowledge[]: z.infer<typeof knowledgeItemSchema>':
        'schema without a tenant key',
    'integration.controller.ts#checkHasConnectionByPlatform query any':
        'reads platform and category; the organization is the session one (check-has-connection.use-case.ts)',
    'notification.controller.ts#upsertRoutingRules body rules[].channels: Record<string, boolean>':
        'channel name to on/off',
    'organizationParameters.controller.ts#createOrUpdate body configValue: any':
        'the value stored under the key, for the session organization',
    'parameters.controller.ts#createOrUpdate body configValue: any':
        'the value stored under the key, for the team the guard checked',
    'parameters.controller.ts#updateOrCreateCodeReviewParameter body configValue.approvalPolicies[]: z.infer<typeof approvalPolicySchema>':
        'schema without a tenant key',
    'parameters.controller.ts#updateOrCreateCodeReviewParameter body configValue.customAgents[].prConditions[]: z.infer<typeof customAgentPrConditionSchema>':
        'schema without a tenant key',
    'parameters.controller.ts#updateOrCreateCodeReviewParameter body configValue.riskCriteria[]: z.infer<typeof riskCriterionSchema>':
        'schema without a tenant key',
    'parameters.controller.ts#updateOrCreateCodeReviewParameter body configValue.riskReviewRouting: z.infer<typeof riskReviewRoutingSchema>':
        'schema without a tenant key',
    'securityScans.controller.ts#acceptedRisks body config: Record<string, unknown>':
        'schema without a tenant key (accepted-risks.ts), for the session organization',
    'securityScans.controller.ts#cloudPlugins body config: Record<string, unknown>':
        'schema without a tenant key (cloud-connection.ts), for the session organization and the team the guard checked',
    'securityScans.controller.ts#threatModel body config: Record<string, unknown>':
        'schema without a tenant key (threat-models.ts), for the session organization',
    'spendLimit.controller.ts#update body modelPricing: Record<string, ManualModelPricing>':
        'model name to price',
};

describe('organization and team ids a handler declares', () => {
    const scans = scanControllers(CONTROLLERS).filter(
        (controller) => !(controller.name in OWN_TENANT_CHECK),
    );

    const declared = scans.flatMap((controller) =>
        controller.handlers.flatMap((handler) =>
            handler.inputs.map((input) => {
                const guards = [...controller.classGuards, ...handler.guards];
                const shape = `${input.source}.${input.keyPath}`;
                return {
                    id: `${input.handler} ${shape}`,
                    hasSession: !(controller.classIsPublic || handler.isPublic),
                    read: guards.some((guard) =>
                        GUARD_READS[guard]?.includes(shape),
                    ),
                };
            }),
        ),
    );

    const freeForm = scans
        .filter((controller) => !controller.name.startsWith('runtime/'))
        .flatMap((controller) =>
            controller.handlers
                .filter(
                    (handler) =>
                        !(controller.classIsPublic || handler.isPublic),
                )
                .flatMap((handler) =>
                    handler.unread.map(
                        (input) =>
                            `${input.handler} ${input.source} ${input.type.replace(/\s+/g, ' ').replace(/<\s+|\s+(?=>)/g, (m) => (m.includes('<') ? '<' : ''))}`,
                    ),
                ),
        );

    it('reads the handlers and their DTOs', () => {
        expect(declared.length).toBeGreaterThan(100);
        // A DTO in another file is followed: the filters of the settings log.
        expect(declared.map((input) => input.id)).toContain(
            'codeReviewSettingLog.controller.ts#findCodeReviewSettingsLogs query.teamId',
        );
    });

    it('each one is in a shape a guard on its handler reads, or is written down with where it is checked', () => {
        const unchecked = declared
            .filter((input) => !(input.hasSession && input.read))
            .map((input) => input.id)
            .filter((id) => !(id in CHECKED_ELSEWHERE));
        expect(unchecked).toEqual([]);
    });

    it('writes down no id that a guard reads or that is gone', () => {
        const stale = Object.keys(CHECKED_ELSEWHERE).filter((id) => {
            const found = declared.find((input) => input.id === id);
            return !found || (found.hasSession && found.read);
        });
        expect(stale).toEqual([]);
    });

    it('an input whose type lists no keys is written down with what the handler reads from it', () => {
        expect(freeForm.filter((id) => !(id in FREE_FORM_INPUTS))).toEqual([]);
        expect(
            Object.keys(FREE_FORM_INPUTS).filter(
                (id) => !freeForm.includes(id),
            ),
        ).toEqual([]);
    });
});
