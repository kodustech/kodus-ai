import { isRabbitContext } from '@golevelup/nestjs-rabbitmq';
import {
    ExecutionContext,
    Injectable,
    UnauthorizedException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthGuard } from '@nestjs/passport';
import { IS_PUBLIC_KEY } from './public.decorator';
import { isSessionExemptRoute } from './session-exempt-routes';

@Injectable()
export class JwtAuthGuard extends AuthGuard('jwt') {
    constructor(private reflector: Reflector) {
        super();
    }

    canActivate(context: ExecutionContext) {
        const shouldSkip = isRabbitContext(context);

        if (shouldSkip) {
            return this.handleRpcRequest(context);
        }

        return this.handleHttpRequest(context);
    }

    handleHttpRequest(context: ExecutionContext) {
        const isPublic = this.reflector.getAllAndOverride<boolean>(
            IS_PUBLIC_KEY,
            [context.getHandler(), context.getClass()],
        );
        if (isPublic) {
            return true;
        }

        const request = context.switchToHttp().getRequest();

        // Routes served without a session beside the `@Public()` handlers:
        // a method and an exact path each (see session-exempt-routes.ts).
        if (isSessionExemptRoute(request?.method, request?.path)) {
            return true;
        }

        return super.canActivate(context);
    }

    handleRpcRequest(context: ExecutionContext) {
        const message = context.switchToRpc().getData();

        // if (this.verifyRabbitMQMessage(message)) {
        return true;
        // }

        //throw new ForbiddenException('Forbidden resource');
    }

    handleRequest(err, user) {
        if (err || !user) {
            throw err || new UnauthorizedException('api.users.unauthorized');
        }
        return user;
    }

    // oxlint-disable-next-line no-unused-private-class-members -- referenced by the disabled check in handleRpcRequest
    private verifyRabbitMQMessage(message: any): boolean {
        if (
            message &&
            message.properties &&
            message.properties.headers &&
            message.properties.headers.authorization
        ) {
            return true;
        }

        return false;
    }
}
