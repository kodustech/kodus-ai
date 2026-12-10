import { z } from 'zod';

const name = z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/);
const sealed = z.string().startsWith('sealed:v1:').max(4096);
export const SuiteBindingsSchema = z.strictObject({
    plain: z.record(name, z.string().max(8192)),
    credentials: z.record(name, sealed),
    app: z.record(name, sealed).optional(),
});
export type SuiteBindings = z.infer<typeof SuiteBindingsSchema>;

export const ConfiguredRolesSchema = z.record(
    z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    z.strictObject({
        service: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/),
        header: z.string().regex(/^[a-zA-Z0-9-]{1,64}$/),
        scheme: z
            .string()
            .regex(/^[A-Za-z]{1,16}$/)
            .optional(),
        reference: sealed,
    }),
);
export type ConfiguredRoles = z.infer<typeof ConfiguredRolesSchema>;

/** Only the trusted worker opens a Run-bound reference. The hub grants exactly these immutable vault paths. */
export const ClaimBindingSchema = z.strictObject({
    consumer: z.enum(['suite', 'probe', 'app']),
    name: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/),
    ref: z.uuid(),
    version: z.number().int().min(1),
    header: z
        .string()
        .regex(/^[A-Za-z0-9-]{1,64}$/)
        .optional(),
    scheme: z
        .string()
        .regex(/^[A-Za-z]{1,16}$/)
        .optional(),
    service: z
        .string()
        .regex(/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/)
        .optional(),
});
export type ClaimBinding = z.infer<typeof ClaimBindingSchema>;

export interface SealedEnvironmentBindings {
    suite?: Record<string, string>;
    roles?: ConfiguredRoles;
    app?: Record<string, string>;
    suiteService?: string;
}

export const BakeBindingsSchema = z.strictObject({
    app: z.record(name, z.string().max(8192)),
    both: z.record(name, z.string().max(8192)),
    revision: z.string().max(256),
});
export type BakeBindings = z.infer<typeof BakeBindingsSchema>;
