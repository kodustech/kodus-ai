import type { OpenAPIObject } from '@nestjs/swagger';

import { changesSomething, isReachable } from './operation-policy';

export interface OperationParameter {
    name: string;
    in: 'path' | 'query';
    required: boolean;
    description?: string;
    schema?: unknown;
}

/** One thing the API does, as the agent sees it. */
export interface Operation {
    /** The document's operationId: `PullRequestController_getExecutions`. */
    id: string;
    method: string;
    path: string;
    summary: string;
    description?: string;
    /** It is only run after the member confirms it. */
    changes: boolean;
    parameters: OperationParameter[];
    body?: { required: boolean; schema: unknown };
}

type OperationObject = NonNullable<OpenAPIObject['paths'][string]['get']>;
type Schemas = NonNullable<NonNullable<OpenAPIObject['components']>['schemas']>;
type SchemaOrReference = Schemas[string];
type SchemaObject = Exclude<SchemaOrReference, { $ref: string }>;
type ParameterObject = Exclude<
    NonNullable<OperationObject['parameters']>[number],
    { $ref: string }
>;

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const;

/** Nested schemas past this depth say only their type. */
const MAX_SCHEMA_DEPTH = 5;

/**
 * The operations a member can ask for, read from the API's own OpenAPI
 * document: a route added to the API is one Kody can use, with nothing to
 * register here. Only routes that take a member's session are listed.
 *
 * `undocumentedBodies` are the operations whose handler reads a body the
 * document does not describe. The agent could only guess it, so they are left
 * out until the route gets a DTO.
 */
export function buildOperationCatalog(
    document: OpenAPIObject,
    undocumentedBodies: ReadonlySet<string> = new Set(),
): Operation[] {
    const schemas = document.components?.schemas ?? {};
    const operations: Operation[] = [];

    for (const [path, item] of Object.entries(document.paths)) {
        if (!isReachable(path)) continue;
        for (const method of METHODS) {
            const op = item[method] as OperationObject | undefined;
            if (!op?.operationId || !takesSession(op)) continue;
            if (undocumentedBodies.has(op.operationId)) continue;

            const body = bodyOf(op, schemas);
            if (body === 'undescribed') continue;

            operations.push({
                id: op.operationId,
                method: method.toUpperCase(),
                path,
                summary: op.summary ?? op.operationId,
                description: op.description,
                changes: changesSomething(method.toUpperCase(), path),
                parameters: parametersOf(op, schemas),
                ...(body ? { body } : {}),
            });
        }
    }

    return operations;
}

function takesSession(op: OperationObject): boolean {
    return (op.security ?? []).some((scheme) => Object.hasOwn(scheme, 'jwt'));
}

function parametersOf(
    op: OperationObject,
    schemas: Schemas,
): OperationParameter[] {
    return ((op.parameters ?? []) as ParameterObject[])
        .filter((p) => p.in === 'path' || p.in === 'query')
        .map((p) => ({
            name: p.name,
            in: p.in as 'path' | 'query',
            required: p.in === 'path' || p.required === true,
            ...(p.description ? { description: p.description } : {}),
            ...(p.schema ? { schema: inline(p.schema, schemas) } : {}),
        }));
}

function bodyOf(
    op: OperationObject,
    schemas: Schemas,
): Operation['body'] | 'undescribed' | undefined {
    const request = op.requestBody;
    if (!request || '$ref' in request) return undefined;
    const raw = request.content?.['application/json']?.schema;
    if (!raw) return 'undescribed';
    const schema = inline(raw, schemas) as SchemaObject;
    const described =
        Object.keys(schema.properties ?? {}).length > 0 ||
        !!schema.items ||
        !!schema.additionalProperties ||
        !!(schema.oneOf ?? schema.anyOf ?? schema.allOf);
    return described
        ? { required: request.required === true, schema }
        : 'undescribed';
}

/** The schema with its references resolved, down to MAX_SCHEMA_DEPTH. */
function inline(schema: unknown, schemas: Schemas, depth = 0): unknown {
    if (Array.isArray(schema)) {
        return schema.map((s) => inline(s, schemas, depth));
    }
    if (!schema || typeof schema !== 'object') return schema;

    const ref = (schema as { $ref?: string }).$ref;
    if (ref) {
        if (depth >= MAX_SCHEMA_DEPTH) return { type: 'object' };
        return inline(schemas[ref.split('/').at(-1) ?? ''], schemas, depth + 1);
    }
    return Object.fromEntries(
        Object.entries(schema).map(([key, value]) => [
            key,
            inline(value, schemas, depth),
        ]),
    );
}

const words = (text: string): string[] =>
    text
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .toLowerCase()
        .split(/[^a-z0-9]+/)
        .filter((w) => w.length > 1)
        // "rules" finds "rule", "repositories" finds "repository".
        .map((w) => w.replace(/ies$/, 'y').replace(/([^s])s$/, '$1'));

/** Words that say nothing about which operation is meant. */
const NOISE = new Set(
    words('the a an of for to in on and or with by my our this'),
);

/**
 * The operations that match, best first. Rare words weigh more than common
 * ones, and a hit in the summary or the path more than one in the prose.
 */
export function searchOperations(
    operations: readonly Operation[],
    query: string,
    limit: number,
): Operation[] {
    const wanted = [...new Set(words(query))].filter((w) => !NOISE.has(w));
    if (!wanted.length) return [];

    const indexed = operations.map((op) => ({
        op,
        strong: new Set(words(`${op.summary} ${op.path} ${op.id}`)),
        weak: new Set(words(op.description ?? '')),
    }));
    const rarity = new Map(
        wanted.map((w) => {
            const seen = indexed.filter(
                (i) => i.strong.has(w) || i.weak.has(w),
            ).length;
            return [w, Math.log(1 + operations.length / (1 + seen))];
        }),
    );

    return indexed
        .map(({ op, strong, weak }) => ({
            op,
            score: wanted.reduce(
                (sum, w) =>
                    sum +
                    (strong.has(w) ? 3 : weak.has(w) ? 1 : 0) *
                        (rarity.get(w) ?? 0),
                0,
            ),
        }))
        .filter((r) => r.score > 0)
        .sort((a, b) => b.score - a.score)
        .slice(0, limit)
        .map((r) => r.op);
}
