import { INestApplication, INestApplicationContext } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { DocumentBuilder, SwaggerModule } from '@nestjs/swagger';

import {
    buildOperationCatalog,
    Operation,
} from '@libs/agents/infrastructure/services/agents/operations/operation-catalog';
import { OperationCatalogService } from '@libs/agents/infrastructure/services/agents/operations/operation-catalog.service';

/** Nest's metadata key for a handler's arguments, and its number for @Body(). */
const ROUTE_ARGUMENTS = '__routeArguments__';
const BODY_ARGUMENT = 3;

/** Gives conversations the operations of this API (see buildOperationCatalog). */
export function provideOperationCatalog(app: INestApplication): void {
    app.get(OperationCatalogService, { strict: false }).provide(() =>
        readOperationCatalog(app),
    );
}

export function readOperationCatalog(app: INestApplication): Operation[] {
    const document = SwaggerModule.createDocument(
        app,
        new DocumentBuilder().build(),
    );
    const described = new Set(
        Object.values(document.paths).flatMap((item) =>
            Object.values(item as Record<string, any>)
                .filter((op) => op?.operationId && op.requestBody)
                .map((op) => op.operationId as string),
        ),
    );
    const undocumented = [...handlersWithBody(app)].filter(
        (id) => !described.has(id),
    );
    return buildOperationCatalog(document, new Set(undocumented));
}

/**
 * The handlers that read a body, by operationId. A body typed inline leaves
 * nothing in the document, which then looks the same as a route with no body.
 */
function* handlersWithBody(app: INestApplicationContext): Generator<string> {
    for (const module of app.get(ModulesContainer).values()) {
        for (const { metatype } of module.controllers.values()) {
            if (typeof metatype !== 'function') continue;
            const prototype = metatype.prototype as object;
            for (const name of Object.getOwnPropertyNames(prototype)) {
                const args = Reflect.getMetadata(
                    ROUTE_ARGUMENTS,
                    metatype,
                    name,
                ) as Record<string, unknown> | undefined;
                const readsBody = Object.keys(args ?? {}).some(
                    (key) => Number(key.split(':')[0]) === BODY_ARGUMENT,
                );
                if (readsBody) yield `${metatype.name}_${name}`;
            }
        }
    }
}
