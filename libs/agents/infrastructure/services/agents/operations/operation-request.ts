import type { Operation } from './operation-catalog';

export interface OperationInput {
    path?: Record<string, unknown>;
    query?: Record<string, unknown>;
    body?: unknown;
}

/** A call ready to be sent, and all of it: what is confirmed is what runs. */
export interface OperationRequest {
    operationId: string;
    method: string;
    /** Path and query, relative to the API. */
    url: string;
    body?: unknown;
}

/** The input does not make a call to this operation; the message says why. */
export class InvalidOperationInput extends Error {}

export function toOperationRequest(
    operation: Operation,
    input: OperationInput,
): OperationRequest {
    const missing = operation.parameters.filter(
        (p) => p.required && isAbsent(input[p.in]?.[p.name]),
    );
    if (missing.length) {
        throw new InvalidOperationInput(
            `Missing ${missing.map((p) => `${p.in}.${p.name}`).join(', ')}.`,
        );
    }
    if (operation.body?.required && isAbsent(input.body)) {
        throw new InvalidOperationInput('Missing body.');
    }
    if (!operation.body && !isAbsent(input.body)) {
        throw new InvalidOperationInput('This operation takes no body.');
    }

    const path = operation.path.replace(/\{([^}]+)\}/g, (_, name: string) => {
        const value = String(input.path?.[name]);
        // A dot segment survives encoding and would name another route.
        if (value === '.' || value === '..') {
            throw new InvalidOperationInput(`path.${name} is not valid.`);
        }
        return encodeURIComponent(value);
    });

    const known = new Set(
        operation.parameters.filter((p) => p.in === 'query').map((p) => p.name),
    );
    const query = new URLSearchParams();
    for (const [name, value] of Object.entries(input.query ?? {})) {
        if (isAbsent(value)) continue;
        if (!known.has(name)) {
            throw new InvalidOperationInput(
                `query.${name} is not a parameter of this operation.`,
            );
        }
        for (const item of [value].flat()) {
            query.append(
                name,
                typeof item === 'object' ? JSON.stringify(item) : String(item),
            );
        }
    }
    const search = query.toString();

    return {
        operationId: operation.id,
        method: operation.method,
        url: search ? `${path}?${search}` : path,
        ...(isAbsent(input.body) ? {} : { body: input.body }),
    };
}

const isAbsent = (value: unknown): boolean =>
    value === undefined || value === null || value === '';
