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

/**
 * The most accounts an environment holds (variables and accounts of every method), and so the most login bindings of a
 * claim. The cell hides each login account's email and local part in recorded pages and its browser runner takes 32
 * values at most: 8 accounts x 2, plus the recipe login's email, stay under it.
 */
export const MAX_ENVIRONMENT_ACCOUNTS = 8;

/** Test accounts that sign in with email and password (docs/runtime/environment-login.md "Learned login"). */
export const ConfiguredLoginsSchema = z.record(
    z.string().regex(/^[a-z][a-z0-9_-]{0,31}$/),
    z.strictObject({ reference: sealed, /** The sealed pointer to the account's email, read by the cell from the vault: the email itself never travels. */ emailReference: sealed, /** Where the sign-in page is: the learner's starting point, not a secret. */ loginPath: z.string().max(2048).regex(/^\/(?!\/)[^\\\s\x00-\x1f]*$/).optional() }),
);
export type ConfiguredLogins = z.infer<typeof ConfiguredLoginsSchema>;

/** Only the trusted worker opens a Run-bound reference. The hub grants exactly these immutable vault paths. */
export const ClaimBindingSchema = z.strictObject({
    consumer: z.enum(['suite', 'probe', 'app', 'login']),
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
    /** A login binding's email lives in the vault beside its password (`ref` is the password): the cell reads `emailRef-v1`, so no frame carries the email. */
    emailRef: z.uuid().optional(),
}).refine((b) => (b.consumer === 'login') === (b.emailRef !== undefined) && (b.consumer !== 'login' || (!b.header && !b.scheme && !b.service && /^[a-z][a-z0-9_-]{0,31}$/.test(b.name))), {
    message: 'a login binding names a role and points at the vault entry of its email, and nothing of a header',
    path: ['emailRef'],
});
export type ClaimBinding = z.infer<typeof ClaimBindingSchema>;

export interface SealedEnvironmentBindings {
    suite?: Record<string, string>;
    roles?: ConfiguredRoles;
    logins?: ConfiguredLogins;
    app?: Record<string, string>;
    suiteService?: string;
}

export const BakeBindingsSchema = z.strictObject({
    app: z.record(name, z.string().max(8192)),
    both: z.record(name, z.string().max(8192)),
    revision: z.string().max(256),
});
export type BakeBindings = z.infer<typeof BakeBindingsSchema>;
