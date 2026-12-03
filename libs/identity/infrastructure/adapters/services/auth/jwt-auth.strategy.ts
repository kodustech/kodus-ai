import { Inject, Injectable, UnauthorizedException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';

import { JWT } from '@libs/core/infrastructure/config/types/jwt/jwt';
import {
    AccessTokenClaims,
    verifySessionUser,
} from '@libs/identity/domain/auth/session-user';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';

@Injectable()
export class JwtStrategy extends PassportStrategy(Strategy, 'jwt') {
    protected jwtConfig: JWT;

    constructor(
        private readonly configService: ConfigService,
        @Inject(AUTH_SERVICE_TOKEN)
        private readonly authService: IAuthService,
    ) {
        super({
            jwtFromRequest: ExtractJwt.fromAuthHeaderAsBearerToken(),
            ignoreExpiration: false,
            secretOrKey: configService.get<JWT>('jwtConfig').secret,
        });

        this.jwtConfig = this.configService.get<JWT>('jwtConfig');
    }

    async validate(payload: AccessTokenClaims) {
        const user = await this.authService.validateUser({
            email: payload.email,
        });

        if (!verifySessionUser(payload, user).ok) {
            throw new UnauthorizedException();
        }

        delete user.password;

        return user;
    }
}
