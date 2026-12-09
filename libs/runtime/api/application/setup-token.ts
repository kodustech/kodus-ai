import { ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';

import type { EnvironmentSetupRecord } from '@libs/runtime/run';
import { templateSetupKey } from '@libs/runtime/placement/candidate-pools';

import type { RuntimeApiConfig, RuntimeEnvironmentSetupReader } from '../domain/ports';
import { InvalidRunTokenError, isSetupToken, type SetupTokenClaims, verifySetupToken } from '../domain/run-token';

/**
 * The claims of the setup token a worker call carries (`Authorization: Bearer
 * <setup token>`), the only credential of the internal setup routes: 503
 * without the token secret, 401 for anything that is not a valid, unexpired
 * setup token (a Run token included).
 */
export function openSetupToken(config: Pick<RuntimeApiConfig, 'runTokenSecret'>, authorization: string | undefined, now: Date, what: string): SetupTokenClaims {
    if (!config.runTokenSecret) throw new ServiceUnavailableException(`Runtime ${what} is not configured`);
    const token = /^Bearer\s+(\S+)$/i.exec(authorization ?? '')?.[1];
    if (!token) throw new UnauthorizedException('Setup token required');
    if (!isSetupToken(token)) throw new UnauthorizedException('Invalid setup token (not a setup token)');
    try {
        return verifySetupToken(token, config.runTokenSecret, now);
    } catch (e) {
        if (e instanceof InvalidRunTokenError) throw new UnauthorizedException(`Invalid setup token (${e.reason})`);
        throw e;
    }
}

/**
 * The setup record a setup token names. A template build's setup (key `template:<org>/<env>:<hostId>`) keeps its record
 * apart from the environment's own (runtime_template_setups): read as the environment's latest, it is never there, and
 * every later call of that setup (a repair's tokens and recipe, a learn boot) read as absent. Any other key: the
 * environment's latest setup, which the caller still checks holds that key.
 */
export function setupNamedBy(
    setups: Pick<RuntimeEnvironmentSetupReader, 'get' | 'template'>,
    claims: Pick<SetupTokenClaims, 'organizationId' | 'environmentId' | 'setupKey'>,
): Promise<EnvironmentSetupRecord | null> {
    return templateSetupKey(claims.organizationId, claims.setupKey)
        ? (setups.template?.(claims.organizationId, claims.environmentId, claims.setupKey) ?? Promise.resolve(null))
        : setups.get(claims.organizationId, claims.environmentId);
}
