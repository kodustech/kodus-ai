import * as fs from 'node:fs';

import Ajv, { ErrorObject } from 'ajv';
import * as yaml from 'js-yaml';

import codereviewConfigSchema from '@libs/common/schemas/codereview.json';
import { KodusConfigFile } from '@libs/core/infrastructure/config/types/general/codeReview.type';
import { CodeReviewParameter } from '@libs/core/infrastructure/config/types/general/codeReviewConfig.type';
import { approvalPoliciesSchema } from '@libs/core/infrastructure/config/types/general/approval-policies';
import { findingDismissalSchema } from '@libs/core/infrastructure/config/types/general/finding-dismissal';
import {
    riskCriteriaInputSchema,
    riskReviewRoutingSchema,
} from '@libs/core/infrastructure/config/types/general/risk-assessment';

interface IValidateKodusConfigFileReturn {
    isValidConfigFile: boolean;
    validationErrors?: ErrorObject<string, Record<string, any>, unknown>[];
    errorMessages?: string;
    isDeprecated?: boolean;
}

/** Shared semantic validation for the live YAML loader and the schema validator. */
export function validateRiskApprovalSettings(input: unknown): ErrorObject[] {
    if (!input || typeof input !== 'object' || Array.isArray(input))
        return [
            {
                instancePath: '',
                schemaPath: '#',
                keyword: 'type',
                params: { type: 'object' },
                message: 'must be an object',
            },
        ];
    const config = input as Record<string, unknown>;
    const checks = [
        ['approvalPolicies', approvalPoliciesSchema],
        ['findingDismissal', findingDismissalSchema],
        ['riskCriteria', riskCriteriaInputSchema],
        ['riskReviewRouting', riskReviewRoutingSchema],
    ] as const;
    const errors: ErrorObject[] = [];
    for (const [key, schema] of checks) {
        if (config[key] === undefined) continue;
        if (!schema.safeParse(config[key]).success)
            errors.push({
                instancePath: `/${key}`,
                schemaPath: `#/properties/${key}`,
                keyword: 'format',
                params: {},
                message: 'must satisfy the code review settings contract',
            });
    }
    if (
        config.riskAssessmentActive !== undefined &&
        typeof config.riskAssessmentActive !== 'boolean'
    )
        errors.push({
            instancePath: '/riskAssessmentActive',
            schemaPath: '#/properties/riskAssessmentActive',
            keyword: 'type',
            params: { type: 'boolean' },
            message: 'must be boolean',
        });
    return errors;
}

export default function validateKodusConfigFile(
    configFile: any,
): IValidateKodusConfigFileReturn {
    if (!configFile) {
        return {
            isValidConfigFile: false,
            errorMessages: 'Configuration file is null or undefined',
            isDeprecated: false,
            validationErrors: [],
        };
    }

    const ajv = new Ajv({ allErrors: true });
    const validate = ajv.compile(codereviewConfigSchema);

    let isDeprecated = false;

    const currentVersion = '1.2';

    const fileVersion = configFile.version
        ? configFile.version
        : currentVersion;

    // Backward compatibility handling
    if (fileVersion !== currentVersion) {
        isDeprecated = true;
        // // Handle version-specific updates
        // if (fileVersion === '0.9') {
        //     // Example: Migrate from version 0.9 to 1.0
        //     // Set default values for new properties
        //     configFile.newProperty = 'defaultValue'; // Example of adding a new property
        //     // Map old property names to new ones if necessary
        //     // configFile.newPropertyName = configFile.oldPropertyName;
        //     // delete configFile.oldPropertyName; // Remove old property if no longer needed
        // }
        // // Add more version checks as needed

        if (fileVersion === '1.0') {
            delete configFile.automaticPRMergingActive;
            configFile.pullRequestApprovalActive = false;
            configFile.isRequestChanges = false;
        }

        if (fileVersion === '1.1') {
            configFile.isRequestChanges = false;
        }
    }

    // Validate the configuration file
    if (validate(configFile)) {
        const semanticErrors = validateRiskApprovalSettings(configFile);
        if (semanticErrors.length)
            return {
                isValidConfigFile: false,
                validationErrors: semanticErrors,
                errorMessages: formatValidationErrors(semanticErrors),
                isDeprecated,
            };
        return { isValidConfigFile: true, validationErrors: [], isDeprecated };
    } else {
        const errorMessages = formatValidationErrors(validate.errors || []);
        return {
            isValidConfigFile: false,
            validationErrors: validate.errors,
            errorMessages: errorMessages,
            isDeprecated,
        };
    }
}

export function isParameterValidInConfigFile(
    parameterKey: string,
    errors: ErrorObject<string, Record<string, any>, unknown>[],
): boolean {
    const invalidParams = getInvalidParameterKeys(errors);
    return !invalidParams.includes(parameterKey);
}

export function getDefaultKodusConfigFile(): Omit<KodusConfigFile, 'version'> {
    const kodusConfigYMLfile = yaml.load(
        fs.readFileSync('default-kodus-config.yml', 'utf8'),
    ) as KodusConfigFile;

    const { version, ...kodusDefaultConfigFile } = kodusConfigYMLfile;

    return kodusDefaultConfigFile;
}

/**
 * Builds the default global `code_review_config` row for a brand-new team.
 *
 * Mirrors what UpdateOrCreateCodeReviewParameterUseCase.createNewGlobalConfig
 * persists for the empty-input case: an empty delta over the shipped defaults
 * (so every setting resolves to its default at merge time) with no
 * repositories attached yet. Kept as a pure builder so it can be reused by the
 * backend guarantees (team creation, review-time self-heal, repository sync)
 * without duplicating the shape or drifting from the default config.
 */
export function buildDefaultGlobalCodeReviewConfig(): CodeReviewParameter {
    return {
        id: 'global',
        name: 'Global',
        isSelected: true,
        configs: {},
        repositories: [],
    };
}

/**
 * The row written at team creation. Learning from past reviews ships on, so
 * teams that predate it being opt-in keep it, including when a self-heal
 * creates their missing row from the builder above. A team created now
 * starts with it off until onboarding (or Settings) turns it on.
 */
export function buildNewTeamGlobalCodeReviewConfig(): CodeReviewParameter {
    return {
        ...buildDefaultGlobalCodeReviewConfig(),
        configs: { kodyRulesGeneratorEnabled: false },
    };
}

function formatValidationErrors(errors: ErrorObject[]): string {
    return errors
        .map((error) => {
            const { keyword, instancePath, schemaPath, params, message } =
                error;

            // Construct a detailed error message
            let errorMessage = `Error: ${message || 'Validation error'}`;
            errorMessage += `\n  Keyword: ${keyword}`;
            errorMessage += `\n  Instance Path: ${instancePath}`;
            errorMessage += `\n  Schema Path: ${schemaPath}`;

            // Include additional parameters if available
            if (params) {
                errorMessage += `\n  Params: ${JSON.stringify(params)}`;
            }

            return errorMessage;
        })
        .join('\n\n');
}

function getInvalidParameterKeys(
    errors: ErrorObject<string, Record<string, any>, unknown>[],
) {
    const invalidParams = new Set<string>(); // Use a Set to avoid duplicates

    if (errors) {
        errors.forEach((error) => {
            if (error.keyword === 'required') {
                // For 'required' errors, add the missing property name
                invalidParams.add(error.params.missingProperty);
            } else if (error.keyword === 'additionalProperties') {
                // For 'additionalProperties' errors, add the additional property name
                invalidParams.add(error.params.additionalProperty);
            } else if (
                error.keyword === 'maximum' ||
                error.keyword === 'exclusiveMaximum'
            ) {
                // For 'maximum' or 'exclusiveMaximum' errors, add the property name
                const lastPathPart = getLastPathPart(error.instancePath);
                if (lastPathPart) {
                    invalidParams.add(lastPathPart); // Add the last part if it exists
                }
            } else {
                // For other errors, extract the property name from instancePath
                const lastPathPart = getLastPathPart(error.instancePath);
                if (lastPathPart) {
                    invalidParams.add(lastPathPart); // Add the last part if it exists
                }
            }
        });
    }

    return Array.from(invalidParams); // Convert Set back to Array
}

function getLastPathPart(instancePath: string): string | null {
    const pathParts = instancePath.split('/').filter(Boolean);
    return pathParts.length > 0 ? pathParts[pathParts.length - 1] : null;
}
