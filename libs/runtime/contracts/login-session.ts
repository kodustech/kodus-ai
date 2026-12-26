import { z } from 'zod';
import { BrowserStepSchema, ProbeTargetSchema } from '@libs/runtime/probe/probe.schema';
import { browserSelectorProblem } from './browser-exploration';

// A test account's sign-in, learned once and replayed by the cell (docs/runtime/environment-login.md "Learned login").
// The model and the worker only ever hold placeholders; the cell swaps them for the account's values inside the machine.

export const LOGIN_ROLE_PATTERN = /^[a-z][a-z0-9_-]{0,31}$/;
/** The whole value of a fill step: the role's email or password, swapped by the cell. */
export const LOGIN_PLACEHOLDER = /^\{\{kody:([a-z][a-z0-9_-]{0,31})\.(email|password)\}\}$/;
/** Any placeholder-looking text: refused anywhere it is not the whole value of a fill. */
export const LOGIN_PLACEHOLDER_ANYWHERE = /\{\{\s*kody:/i;

export const LOGIN_SESSION_LIMITS = { steps: 12, timeoutMs: 45_000, runnerGraceMs: 10_000 } as const;

export type LoginField = 'email' | 'password';

export function loginPlaceholder(role: string, field: LoginField): string {
    return `{{kody:${role}.${field}}}`;
}

/** The role and field a fill value names, or undefined when it is not exactly one placeholder. */
export function placeholderOf(value: string): { role: string; field: LoginField } | undefined {
    const m = LOGIN_PLACEHOLDER.exec(value);
    return m ? { role: m[1], field: m[2] as LoginField } : undefined;
}

/** The steps a sign-in may use: navigation and form actions, no assertion, no capture. */
export const LoginStepSchema = z.union([
    BrowserStepSchema.options[0],
    BrowserStepSchema.options[1],
    BrowserStepSchema.options[2],
    BrowserStepSchema.options[4],
    BrowserStepSchema.options[5],
]);
export type LoginStep = z.infer<typeof LoginStepSchema>;

const selectorOf = (step: LoginStep): string | undefined =>
    'click' in step ? step.click : 'fill' in step ? step.fill[0] : 'waitFor' in step ? step.waitFor : undefined;

/**
 * Where each placeholder may stand: the whole value of a fill, naming the script's own role. Returns the first problem,
 * or undefined. Mirrored by the cell (internal/browser login script check).
 */
export function loginScriptProblem(role: string, steps: readonly LoginStep[], signedIn: string): string | undefined {
    if (!steps.length || !('goto' in steps[0])) return 'a sign-in starts with goto';
    let email = false;
    let password = false;
    for (const [i, step] of steps.entries()) {
        const selector = selectorOf(step);
        if (selector !== undefined && (browserSelectorProblem(selector) || LOGIN_PLACEHOLDER_ANYWHERE.test(selector)))
            return `step ${i}: a stable CSS selector with no placeholder`;
        if ('fill' in step) {
            const value = step.fill[1];
            const named = placeholderOf(value);
            if (named) {
                if (named.role !== role) return `step ${i}: a placeholder of another role`;
                if (named.field === 'email') email = true;
                else password = true;
            } else if (LOGIN_PLACEHOLDER_ANYWHERE.test(value)) return `step ${i}: a placeholder is the whole value of a fill`;
        } else if ('goto' in step && LOGIN_PLACEHOLDER_ANYWHERE.test(step.goto)) return `step ${i}: no placeholder in a path`;
        else if ('press' in step && LOGIN_PLACEHOLDER_ANYWHERE.test(step.press)) return `step ${i}: no placeholder in a key`;
    }
    if (!password) return 'a sign-in fills the password placeholder';
    if (!email) return 'a sign-in fills the email placeholder';
    if (browserSelectorProblem(signedIn) || LOGIN_PLACEHOLDER_ANYWHERE.test(signedIn)) return 'the signed-in selector is a stable CSS selector';
    return undefined;
}

export const LoginScriptSchema = z
    .strictObject({
        steps: z.array(LoginStepSchema).min(2).max(LOGIN_SESSION_LIMITS.steps),
        /** Visible only once signed in; the sign-in failed when it never shows. */
        signedIn: z.string().min(1).max(1_024),
    });
export type LoginScript = z.infer<typeof LoginScriptSchema>;

/** session.open: sign the claim in as a role with a script; the session stays in the cell. */
export const SessionOpenRequestSchema = z
    .strictObject({
        role: z.string().regex(LOGIN_ROLE_PATTERN),
        script: LoginScriptSchema,
        /** The http expose the page loads from. Absent: the first http expose. */
        target: ProbeTargetSchema.optional(),
        viewport: z.strictObject({ width: z.number().int().min(200).max(4096), height: z.number().int().min(200).max(4096) }),
        timeoutMs: z.number().int().min(1_000).max(LOGIN_SESSION_LIMITS.timeoutMs),
    })
    .superRefine((r, ctx) => {
        // Mirrored by the Go decoder; refinements do not reach JSON Schema.
        const problem = loginScriptProblem(r.role, r.script.steps, r.script.signedIn);
        if (problem) ctx.addIssue({ code: 'custom', message: problem, path: ['script'] });
    });
export type SessionOpenRequest = z.infer<typeof SessionOpenRequestSchema>;

/** Why a sign-in failed, closed: never the page's own text. */
export const SESSION_FAILURE_CODES = [
    'credential_unavailable',
    'placeholder_refused',
    'login_page',
    'field_missing',
    'not_a_password_field',
    'step_failed',
    'not_signed_in',
    'timeout',
    'runner_failed',
    'unavailable',
] as const;
export type SessionFailureCode = (typeof SESSION_FAILURE_CODES)[number];

/**
 * The failures that come from the saved script or the login page itself: only these say the script no longer signs in, so
 * only these send the next Run back to learning. A timeout, an unavailable runner or a credential the cell could not read
 * says nothing about the script.
 */
export const LOGIN_PATH_FAILURE_CODES: readonly SessionFailureCode[] = ['login_page', 'field_missing', 'not_a_password_field', 'step_failed', 'not_signed_in'];
export const isLoginPathFailure = (code: string): boolean => (LOGIN_PATH_FAILURE_CODES as readonly string[]).includes(code);

export const SessionOpenResultSchema = z
    .strictObject({
        status: z.enum(['open', 'failed']),
        /** What an open session carries for HTTP probes, as kinds only: never a value. */
        carries: z.array(z.enum(['cookies', 'authorization'])).max(2).optional(),
        /** Why a sign-in failed. */
        code: z.enum(SESSION_FAILURE_CODES).optional(),
        /** The index of the step that failed, when one did. */
        step: z.number().int().min(0).max(LOGIN_SESSION_LIMITS.steps).optional(),
        durationMs: z.number().int().min(0).max(120_000),
    })
    .superRefine((r, ctx) => {
        // Mirrored by the Go side; refinements do not reach JSON Schema.
        if (r.status === 'open' && (r.code !== undefined || r.step !== undefined))
            ctx.addIssue({ code: 'custom', message: 'an open session names no failure', path: ['code'] });
        if (r.status === 'failed' && (r.code === undefined || r.carries !== undefined))
            ctx.addIssue({ code: 'custom', message: 'a failed sign-in names its code and carries nothing', path: ['code'] });
    });
export type SessionOpenResult = z.infer<typeof SessionOpenResultSchema>;

/**
 * A sign-in as it is learned and stored: the script, and the http service that serves its page when that is not the first one
 * the recipe exposes (an API declared before the frontend). The cell takes the target beside the script, never inside it.
 */
export const LearnedLoginSchema = LoginScriptSchema.extend({ target: ProbeTargetSchema.optional() });
export type LearnedLogin = z.infer<typeof LearnedLoginSchema>;

/** What the learner sends: signedIn may be left out, for the page after the sign-in is one it never sees (formGoneSelector). */
export const LearnedLoginDraftSchema = LearnedLoginSchema.partial({ signedIn: true });

/** The selectors a sign-in fills. */
export const filledSelectors = (steps: readonly LoginStep[]): string[] => [...new Set(steps.flatMap((s) => ('fill' in s ? [s.fill[0]] : [])))];

const without = (root: string, fields: readonly string[]): string => `${root}${[...new Set(['input[type="password"]', ...fields])].map((s) => `:not(:has(${s}))`).join('')}`;
/** Shows once no field of the sign-in is on the page: what "signed in" looks like when nobody can name an element behind it. */
export const formGoneSelector = (steps: readonly LoginStep[]): string => without('body', filledSelectors(steps));

/** An email or password input named by its type, as the element the selector ends in: a click on it moves the focus and nothing else. No list: its first match may be a button. */
const TYPED_FIELD = /^[^,]*\[type=(["']?)(?:email|password)\1\]$/;
/** A step that cannot leave the page: a wait, a fill, the key that moves between fields, a click on a field. Any other may have. */
const staysOnPage = (step: LoginStep, fields: readonly string[]): boolean =>
    'fill' in step || 'waitFor' in step || ('press' in step && /^(?:Shift\+)?Tab$/.test(step.press)) || ('click' in step && (fields.includes(step.click) || TYPED_FIELD.test(step.click)));

/**
 * The fields that tell the sign-in page from any other, for a script written by a model that saw no page: its selectors are broad,
 * and many signed-in pages have an email field of their own. The password field does, except on a form that asks for the email on
 * a page of its own (a step between the two fills that may have left the page): a refused sign-in returns to that page, which shows the email field alone.
 * A password field is also known by its name or autocomplete: the button that shows the password changes its type.
 */
const signInFields = (steps: readonly LoginStep[]): string[] => {
    const filled = (field: LoginField) => steps.flatMap((s, at) => ('fill' in s && placeholderOf(s.fill[1])?.field === field ? [{ at, selector: s.fill[0] }] : []));
    const passwords = filled('password');
    const fields = filledSelectors(steps);
    const emails = filled('email').filter((e) => steps.some((s, i) => i > e.at && i < (passwords[0]?.at ?? 0) && !staysOnPage(s, fields)));
    return ['input[autocomplete="current-password"]', 'input[name="password"]', ...[...passwords, ...emails].map((f) => f.selector)];
};
/** formGoneSelector for a script written unseen. */
export const unseenFormGoneSelector = (steps: readonly LoginStep[]): string => without('body', signInFields(steps));

/** `signedIn` shown on a page that is not the sign-in page: what an element named by a model that saw no page must meet, for the sign-in page may show it too. */
export const signedInWithoutForm = (steps: readonly LoginStep[], signedIn: string): string => `${without('html', signInFields(steps))} :is(${signedIn})`;

/** The session.open request that signs `role` in with a learned login, checked. */
export function sessionRequestOf(role: string, { target, ...script }: LearnedLogin) {
    return SessionOpenRequestSchema.safeParse({ role, script, ...(target ? { target } : {}), viewport: { width: 1280, height: 800 }, timeoutMs: LOGIN_SESSION_LIMITS.timeoutMs });
}
