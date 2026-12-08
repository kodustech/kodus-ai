import { INestApplication } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import jwt = require('jsonwebtoken');
import passport = require('passport');
import { ExtractJwt, Strategy as JwtStrategy } from 'passport-jwt';
import request = require('supertest');

import { LicensedRuntimeRelease } from '@libs/ee/runtime/licensed-runtime-release.gate';
import { JwtAuthGuard } from '@libs/identity/infrastructure/adapters/services/auth/jwt-auth.guard';
import { GetRuntimeEntitlementUseCase } from '@libs/runtime/api/application/use-cases/runtime-entitlement.use-case';
import { RUNTIME_RELEASE_GATE, RUNTIME_RELEASE_TRACK } from '@libs/runtime/api/domain/ports';

import { RuntimeEntitlementController } from '../runtime-entitlement.controller';

jest.mock('@libs/core/log/logger', () => ({
    createLogger: () => ({ log: jest.fn(), error: jest.fn(), warn: jest.fn(), debug: jest.fn(), info: jest.fn() }),
}));

const JWT_SECRET = 'test-entitlement-secret';
const LICENSED = 'org-licensed';
const RELEASED_UNLICENSED = 'org-released-unlicensed';
const UNRELEASED = 'org-unreleased';
const userOf = (org: string) => ({ uuid: `user-${org}`, organization: { uuid: org } });
const USERS: Record<string, unknown> = {
    licensed: userOf(LICENSED),
    unlicensed: userOf(RELEASED_UNLICENSED),
    unreleased: userOf(UNRELEASED),
};
const bearer = (who: string) => `Bearer ${jwt.sign({ sub: who }, JWT_SECRET)}`;

/**
 * GET /runtime/entitlement answers the web whether to show the Runtime: the bound gate's yes or no (`enabled`) and
 * the release check alone (`released`), behind the global JWT guard only. The gate here is the real licensed
 * composition over doubles of its two reads, so a released but unlicensed org is `enabled: false, released: true`
 * (the web shows it locked), not a 404.
 */
describe('GET /runtime/entitlement', () => {
    let app: INestApplication;
    const released = new Set([LICENSED, RELEASED_UNLICENSED]);
    const licensed = new Set([LICENSED]);
    const releaseTrack = { isEnabledFor: jest.fn(async (org: string | undefined) => !!org && released.has(org)) };
    const entitlement = { isEntitled: jest.fn(async (org: string) => licensed.has(org)) };

    beforeAll(async () => {
        passport.use(
            'jwt',
            new JwtStrategy({ jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(), secretOrKey: JWT_SECRET }, (payload: any, cb: any) =>
                cb(null, USERS[payload.sub] ?? false),
            ),
        );
        const moduleRef = await Test.createTestingModule({
            controllers: [RuntimeEntitlementController],
            providers: [
                GetRuntimeEntitlementUseCase,
                { provide: RUNTIME_RELEASE_GATE, useValue: new LicensedRuntimeRelease(releaseTrack, entitlement) },
                { provide: RUNTIME_RELEASE_TRACK, useValue: releaseTrack },
                { provide: APP_GUARD, useClass: JwtAuthGuard },
            ],
        }).compile();
        app = moduleRef.createNestApplication();
        await app.init();
        await app.listen(0, '127.0.0.1');
    });

    afterAll(async () => {
        passport.unuse('jwt');
        await app?.close();
    });

    beforeEach(() => jest.clearAllMocks());

    const get = (who?: string) => {
        const req = request(app.getHttpServer()).get('/runtime/entitlement');
        return who ? req.set('Authorization', bearer(who)) : req;
    };

    it('an org on the release track that holds the license is enabled', async () => {
        const res = await get('licensed').expect(200);
        expect(res.body).toEqual({ enabled: true, released: true });
        expect(entitlement.isEntitled).toHaveBeenCalledWith(LICENSED);
    });

    it('an org the Runtime is released to without a license gets enabled false and released true, not a 404', async () => {
        const res = await get('unlicensed').expect(200);
        expect(res.body).toEqual({ enabled: false, released: true });
    });

    it('an org the Runtime is not released to gets false without the license being asked', async () => {
        const res = await get('unreleased').expect(200);
        expect(res.body).toEqual({ enabled: false, released: false });
        expect(entitlement.isEntitled).not.toHaveBeenCalled();
    });

    it('no session is a 401, and the gate is not asked', async () => {
        await get().expect(401);
        expect(releaseTrack.isEnabledFor).not.toHaveBeenCalled();
    });
});
