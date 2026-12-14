import {
    ForbiddenException,
    Inject,
    Injectable,
    UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PassportStrategy } from '@nestjs/passport';
import { ExtractJwt, Strategy } from 'passport-jwt';

import { STATUS } from '@libs/core/infrastructure/config/types/database/status.type';
import { JWT } from '@libs/core/infrastructure/config/types/jwt/jwt';
import {
    AUTH_SERVICE_TOKEN,
    IAuthService,
} from '@libs/identity/domain/auth/contracts/auth.service.contracts';

import { accountAccessFor } from './account-status-access';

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
            // The request path decides which routes an account that is not
            // ACTIVE yet may still call (see account-status-access.ts).
            passReqToCallback: true,
        });

        this.jwtConfig = this.configService.get<JWT>('jwtConfig');
    }

    async validate(request: { path?: string } | undefined, payload: any) {
        const user = await this.authService.validateUser({
            email: payload.email,
        });

        if (!user) {
            throw new UnauthorizedException();
        }

        if (user.role !== payload.role) {
            throw new UnauthorizedException();
        }

        if (user.status !== payload.status || user.status === STATUS.REMOVED) {
            throw new UnauthorizedException();
        }

        // Every guard built on the 'jwt' strategy (the global one and the
        // Runtime guards on @Public routes) ends here, so the account status
        // rule lives in one place.
        const access = accountAccessFor(user.status, request?.path);
        if (access === 'not_active_yet') {
            throw new ForbiddenException('api.users.email_not_confirmed');
        }
        if (access === 'disabled') {
            throw new UnauthorizedException();
        }

        delete user.password;

        return user;
    }
}
