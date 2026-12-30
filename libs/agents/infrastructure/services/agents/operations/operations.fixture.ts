import type { OpenAPIObject } from '@nestjs/swagger';

const session = [{ jwt: [] }];

/** A small API document with one route of each kind the catalog treats. */
export const documentFixture = {
    openapi: '3.0.0',
    info: { title: 't', version: '1' },
    paths: {
        '/pull-requests/executions': {
            get: {
                operationId: 'PullRequestController_getExecutions',
                summary: 'List pull request executions',
                security: session,
                parameters: [
                    { name: 'teamId', in: 'query', required: true },
                    { name: 'status', in: 'query', required: false },
                    { name: 'x-trace', in: 'header', required: false },
                ],
                responses: {},
            },
        },
        '/kody-rules/{ruleId}': {
            put: {
                operationId: 'KodyRulesController_update',
                summary: 'Update a rule',
                security: session,
                parameters: [{ name: 'ruleId', in: 'path', required: true }],
                requestBody: {
                    required: true,
                    content: {
                        'application/json': {
                            schema: { $ref: '#/components/schemas/Rule' },
                        },
                    },
                },
                responses: {},
            },
        },
        '/issues/empty': {
            post: {
                operationId: 'IssuesController_empty',
                summary: 'A body with nothing described',
                security: session,
                requestBody: {
                    required: true,
                    content: {
                        'application/json': { schema: { type: 'object' } },
                    },
                },
                responses: {},
            },
        },
        '/issues/inline': {
            post: {
                operationId: 'IssuesController_inline',
                summary: 'A body the document does not mention',
                security: session,
                responses: {},
            },
        },
        '/issues/public': {
            get: {
                operationId: 'IssuesController_public',
                summary: 'Takes no session',
                responses: {},
            },
        },
        '/auth/login': {
            post: {
                operationId: 'AuthController_login',
                summary: 'Sign in',
                security: session,
                responses: {},
            },
        },
    },
    components: {
        schemas: {
            Rule: {
                type: 'object',
                properties: {
                    title: { type: 'string' },
                    parent: { $ref: '#/components/schemas/Rule' },
                },
            },
        },
    },
} as unknown as OpenAPIObject;
