import { mkdtempSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import {
    Controller,
    DynamicModule,
    Get,
    INestApplication,
    Type,
} from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { Test } from '@nestjs/testing';
import { getOptionsToken } from '@nestjs/throttler';
import request from 'supertest';

import {
    NEST_APP_OPTIONS,
    NEST_HTTP_ROUTING_OPTIONS,
} from '@libs/core/infrastructure/nest/nest-app-options';

/** Every controller a module declares, its own and its imports'. */
function controllersOf(root: Type | DynamicModule): Type[] {
    const seen = new Set<unknown>();
    const found = new Set<Type>();
    const visit = (entry: any) => {
        const module = entry?.module ?? entry;
        if (!module || seen.has(entry)) return;
        seen.add(entry);
        for (const c of [
            ...(Reflect.getMetadata(MODULE_METADATA.CONTROLLERS, module) ?? []),
            ...(entry?.controllers ?? []),
        ]) {
            found.add(c);
        }
        for (const child of [
            ...(Reflect.getMetadata(MODULE_METADATA.IMPORTS, module) ?? []),
            ...(entry?.imports ?? []),
        ]) {
            visit(
                typeof child?.forwardRef === 'function'
                    ? child.forwardRef()
                    : child,
            );
        }
    };
    visit(root);
    return [...found];
}

/** Paths in the order the Express router tries them. */
const routeOrder = (app: INestApplication): string[] =>
    app
        .getHttpAdapter()
        .getInstance()
        .router.stack.filter((layer: any) => layer.route)
        .map(
            (layer: any) =>
                `${Object.keys(layer.route.methods)[0].toUpperCase()} ${layer.route.path}`,
        );

/** Any dependency resolves to an object whose methods all return `{}`. */
const anything = () =>
    new Proxy(
        {},
        { get: (_t, prop) => (prop === 'then' ? undefined : () => ({})) },
    );

/**
 * The auth rate limit guard reads its throttler list when the app starts,
 * so that one dependency must be a real (empty) list.
 */
const stub = (token: unknown) =>
    token === getOptionsToken() ? { throttlers: [] } : anything();

/**
 * The API's routes registered the way main.ts registers them: Nest 12's
 * `specificity` order and duplicate routes failing the boot. Controllers
 * only, with every dependency stubbed: routing does not need them.
 */
describe('API routes (NEST_HTTP_ROUTING_OPTIONS)', () => {
    let app: INestApplication;
    const cwd = process.cwd();
    const env = { ...process.env };

    beforeAll(async () => {
        // ApiModule's config module validates the env when it is imported.
        process.chdir(mkdtempSync(join(tmpdir(), 'kodus-routes-')));
        process.env.API_PORT = '3001';
        process.env.API_RABBITMQ_ENABLED = 'false';
        const { ApiModule } = await import('./api.module');

        const moduleRef = await Test.createTestingModule({
            controllers: controllersOf(ApiModule),
        })
            .useMocker(stub)
            .compile();
        app = moduleRef.createNestApplication({
            ...NEST_APP_OPTIONS,
            ...NEST_HTTP_ROUTING_OPTIONS,
            logger: ['error'],
        });
        // Throws a RouteConflictException on a duplicate route.
        await app.init();
    }, 600_000);

    afterAll(async () => {
        await app?.close();
        process.chdir(cwd);
        process.env = env;
    });

    it.each([
        ['GET /issues/count', 'GET /issues/:id'],
        ['GET /issues/fix-prompt', 'GET /issues/:id'],
        ['GET /security-scans/schedules', 'GET /security-scans/:id'],
        ['PATCH /user/marketing-survey', 'PATCH /user/:targetUserId'],
        ['GET /cli-reviews/executions', 'GET /cli-reviews/:executionUuid'],
    ])('tries %s before %s', (literal, parametric) => {
        const order = routeOrder(app);
        expect(order).toContain(literal);
        expect(order).toContain(parametric);
        expect(order.indexOf(literal)).toBeLessThan(order.indexOf(parametric));
    });
});

describe('NEST_HTTP_ROUTING_OPTIONS on Express', () => {
    @Controller('users')
    class UsersController {
        @Get(':id')
        findOne() {
            return { handler: 'findOne' };
        }

        // Declared after the parametric route on purpose.
        @Get('me')
        findMe() {
            return { handler: 'findMe' };
        }
    }

    @Controller('users')
    class OtherUsersController {
        @Get('me')
        alsoMe() {
            return {};
        }
    }

    const boot = async (controllers: Type[]) => {
        const moduleRef = await Test.createTestingModule({
            controllers,
        }).compile();
        const app = moduleRef.createNestApplication({
            ...NEST_HTTP_ROUTING_OPTIONS,
            logger: false,
        });
        await app.init();
        return app;
    };

    it('routes a literal path to its handler whatever the declaration order', async () => {
        const app = await boot([UsersController]);
        try {
            await request(app.getHttpServer())
                .get('/users/me')
                .expect(200, { handler: 'findMe' });
            await request(app.getHttpServer())
                .get('/users/42')
                .expect(200, { handler: 'findOne' });
        } finally {
            await app.close();
        }
    });

    it('fails the boot on a duplicate route', async () => {
        await expect(
            boot([UsersController, OtherUsersController]),
        ).rejects.toThrow(/GET \/users\/me/);
    });
});
