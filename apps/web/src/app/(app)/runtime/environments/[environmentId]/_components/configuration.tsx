"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { RuntimeSection } from "@components/runtime/section";
import { StatusChip } from "@components/runtime/status-chip";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogTitle,
} from "@components/ui/dialog";
import { Input } from "@components/ui/input";
import { Skeleton } from "@components/ui/skeleton";
import {
    Table,
    TableBody,
    TableCell,
    TableContainer,
    TableHead,
    TableHeader,
    TableRow,
} from "@components/ui/table";
import { toast } from "@components/ui/toaster/use-toast";
import type { SessionFailureCode } from "@libs/runtime/contracts/login-session";
import type {
    AccountLoginState,
    AccountView,
    BindingMetadata,
    VariableFields,
} from "@libs/runtime/contracts/views/environment-configuration";
import { useEnvironmentConfiguration } from "@services/runtime/configuration.query";
import { FileTextIcon, KeyRoundIcon, PlusIcon, UserCheckIcon } from "lucide-react";
import {
    BLOCKED_BEFORE_API_MESSAGE,
    isBlockedBeforeApi,
} from "src/core/utils/blocked-before-api";

type Variable = VariableFields & Partial<BindingMetadata>;
type AccountLogin = AccountLoginState;
type LoginCode = SessionFailureCode;
type Account = AccountView;

const LOGIN_FAILURE_REASON: Record<LoginCode, string> = {
    credential_unavailable:
        "the password or email could not be read; save the account again",
    placeholder_refused: "a placeholder was refused in a place it must not go",
    login_page: "the login page did not load",
    field_missing: "a sign-in field was not found",
    not_a_password_field:
        "the password went to a field that is not a password field",
    step_failed: "a step did not work",
    not_signed_in: "the signed-in element never showed",
    timeout: "the sign-in took too long",
    runner_failed: "the sign-in could not run",
    unavailable: "the sign-in is not available right now",
};

function loginFailureText(login: AccountLogin): string {
    // The cell counts the script's steps from 0; a person counts from 1.
    const where =
        login.step !== undefined ? `step ${login.step + 1}` : "the sign-in";
    const reason = login.code
        ? LOGIN_FAILURE_REASON[login.code]
        : "the sign-in did not work";
    return `Failed at ${where}: ${reason}.`;
}

function loginChip(login: AccountLogin | undefined): ReactNode {
    if (login?.state === "learned") {
        const date = login.at
            ? new Date(login.at).toLocaleDateString("en-US", {
                  year: "numeric",
                  month: "short",
                  day: "numeric",
              })
            : undefined;
        return (
            <span
                title={
                    date
                        ? `Kody learned the sign-in on ${date}`
                        : "Kody learned the sign-in"
                }>
                <StatusChip tone="success">Signed in</StatusChip>
            </span>
        );
    }
    if (login?.state === "failed") {
        return (
            <span title={loginFailureText(login)}>
                <StatusChip tone="warning">Sign-in failed</StatusChip>
            </span>
        );
    }
    if (login?.state === "unavailable") {
        return (
            <span title="The sign-in status could not be read right now">
                <StatusChip tone="neutral">Status unavailable</StatusChip>
            </span>
        );
    }
    return (
        <span title="Kody learns the sign-in on the base side of the first Run whose tests use this role (never on a fork's or a bot's pull request)">
            <StatusChip tone="neutral">Not learned yet</StatusChip>
        </span>
    );
}
type Editor = {
    collection: "variables" | "accounts";
    operation: "add" | "edit" | "delete" | "rotate";
    row?: Variable | Account;
    inherited?: string;
};

const scopeNames = { app: "App", e2e: "Flows", both: "App & Flows" } as const;
const methods = {
    email_password: "Email & Password",
    header_token: "Header / Token",
    login_command: "Login command",
} as const;
// Login commands are no longer run by anything: not offered for new accounts.
const selectableMethods = ["email_password", "header_token"] as const;

const SELECT_CLASS =
    "border-card-lv3/60 bg-card-lv2 text-text-primary focus:border-primary-light/60 h-9 w-full rounded-lg border px-3 text-xs outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-60";

const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface ParsedDotEnv {
    entries: Array<{ name: string; value: string }>;
    invalidLines: number[];
}

export function parseDotEnv(raw: string): ParsedDotEnv {
    const byName = new Map<string, string>();
    const invalidLines: number[] = [];
    const lines = raw.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const body = trimmed.startsWith("export ")
            ? trimmed.slice(7).trim()
            : trimmed;
        const eq = body.indexOf("=");
        if (eq <= 0) {
            invalidLines.push(i + 1);
            continue;
        }
        const name = body.slice(0, eq).trim();
        if (!ENV_NAME_RE.test(name)) {
            invalidLines.push(i + 1);
            continue;
        }
        let value = body.slice(eq + 1).trim();
        if (
            (value.startsWith('"') && value.endsWith('"') && value.length >= 2) ||
            (value.startsWith("'") && value.endsWith("'") && value.length >= 2)
        ) {
            value = value.slice(1, -1);
        }
        byName.set(name, value);
    }

    return {
        entries: Array.from(byName, ([name, value]) => ({ name, value })),
        invalidLines,
    };
}

export interface ParsedAccountEntry {
    role: string;
    method: "email_password" | "header_token";
    loginUrl?: string;
    email?: string;
    value?: string;
    emailEnv?: string;
    passwordEnv?: string;
    header?: string;
    scheme?: string;
    service?: string;
    tokenEnv?: string;
}

export interface ParsedAccountsBlock {
    entries: ParsedAccountEntry[];
    invalidLines: number[];
}

const ROLE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+$/;

function unquote(s: string): string {
    const t = s.trim();
    if (
        (t.startsWith('"') && t.endsWith('"') && t.length >= 2) ||
        (t.startsWith("'") && t.endsWith("'") && t.length >= 2)
    ) {
        return t.slice(1, -1);
    }
    return t;
}

function normalizeRole(raw: string): string {
    return raw
        .trim()
        .toLowerCase()
        .replace(/^(e2e|test|cypress|playwright)_/, "")
        .replace(/[^a-z0-9_-]+/g, "_")
        .replace(/^_+|_+$/g, "");
}

export function parseAccountsBlock(raw: string): ParsedAccountsBlock {
    const byRole = new Map<string, ParsedAccountEntry>();
    const envGroups = new Map<
        string,
        {
            email?: string;
            password?: string;
            loginUrl?: string;
            token?: string;
            header?: string;
            service?: string;
            emailEnv?: string;
            passwordEnv?: string;
            tokenEnv?: string;
            lines: number[];
        }
    >();
    const invalidLines: number[] = [];
    const lines = raw.split(/\r?\n/);

    for (let i = 0; i < lines.length; i++) {
        const trimmed = lines[i].trim();
        if (!trimmed || trimmed.startsWith("#")) continue;
        const body = trimmed.startsWith("export ")
            ? trimmed.slice(7).trim()
            : trimmed;

        // 1. Check .env-style grouped keys: e.g. E2E_ADMIN_EMAIL=..., ADMIN_PASSWORD=..., ADMIN_LOGIN_URL=...
        const envMatch = body.match(
            /^([A-Za-z_][A-Za-z0-9_]*)_(EMAIL|PASSWORD|PASS|LOGIN_URL|TOKEN|HEADER|SERVICE)\s*=\s*(.+)$/,
        );
        if (envMatch) {
            const [, prefix, suffix, rawVal] = envMatch;
            const role = normalizeRole(prefix);
            if (!ROLE_RE.test(role)) {
                invalidLines.push(i + 1);
                continue;
            }
            const fullKey = `${prefix}_${suffix}`;
            const val = unquote(rawVal);
            const g = envGroups.get(role) ?? { lines: [] };
            g.lines.push(i + 1);
            if (suffix === "EMAIL") {
                g.email = val;
                g.emailEnv = fullKey;
            } else if (suffix === "PASSWORD" || suffix === "PASS") {
                g.password = val;
                g.passwordEnv = fullKey;
            } else if (suffix === "LOGIN_URL") {
                g.loginUrl = val;
            } else if (suffix === "TOKEN") {
                g.token = val;
                g.tokenEnv = fullKey;
            } else if (suffix === "HEADER") {
                g.header = val;
            } else if (suffix === "SERVICE") {
                g.service = val;
            }
            envGroups.set(role, g);
            continue;
        }

        // 2. One-line format: role = ...
        const eq = body.indexOf("=");
        if (eq <= 0) {
            invalidLines.push(i + 1);
            continue;
        }
        const role = normalizeRole(body.slice(0, eq));
        const rhs = body.slice(eq + 1).trim();
        if (!ROLE_RE.test(role) || !rhs) {
            invalidLines.push(i + 1);
            continue;
        }

        // `role = cmd: ...` (login command) is no longer accepted: nothing runs it.
        if (/^cmd:/i.test(rhs)) {
            invalidLines.push(i + 1);
            continue;
        }

        // 2b. Header/token: role = header:Authorization=Bearer tok @ api
        if (/^header:\s*/i.test(rhs)) {
            const rest = rhs.replace(/^header:\s*/i, "");
            const atIdx = rest.lastIndexOf(" @ ");
            const headerPart = atIdx >= 0 ? rest.slice(0, atIdx).trim() : rest.trim();
            const service = atIdx >= 0 ? rest.slice(atIdx + 3).trim() : "web";
            const hEq = headerPart.indexOf("=");
            if (hEq <= 0 || !service) {
                invalidLines.push(i + 1);
                continue;
            }
            const header = headerPart.slice(0, hEq).trim();
            const rawToken = unquote(headerPart.slice(hEq + 1));
            const schemeMatch = rawToken.match(/^([A-Za-z]{1,16})\s+(.+)$/);
            const scheme = schemeMatch ? schemeMatch[1] : undefined;
            const value = schemeMatch ? schemeMatch[2].trim() : rawToken;
            if (!header || !value) {
                invalidLines.push(i + 1);
                continue;
            }
            byRole.set(role, {
                role,
                method: "header_token",
                header,
                scheme,
                service,
                value,
            });
            continue;
        }

        // 2c. Email & password: role = qa@company.com : pass123 [@ /login]
        const atUrlIdx = rhs.lastIndexOf(" @ ");
        const credPart = atUrlIdx >= 0 ? rhs.slice(0, atUrlIdx).trim() : rhs;
        const loginUrl =
            atUrlIdx >= 0 ? rhs.slice(atUrlIdx + 3).trim() : "/login";
        const colonIdx = credPart.indexOf(":");
        if (colonIdx <= 0) {
            invalidLines.push(i + 1);
            continue;
        }
        const email = unquote(credPart.slice(0, colonIdx));
        const value = unquote(credPart.slice(colonIdx + 1));
        if (!EMAIL_RE.test(email) || !value || !loginUrl.startsWith("/")) {
            invalidLines.push(i + 1);
            continue;
        }
        byRole.set(role, {
            role,
            method: "email_password",
            email,
            value,
            loginUrl,
        });
    }

    // Resolve .env-style grouped entries
    for (const [role, g] of envGroups) {
        if (g.email && g.password && EMAIL_RE.test(g.email)) {
            const loginUrl = g.loginUrl || "/login";
            if (!loginUrl.startsWith("/")) {
                invalidLines.push(...g.lines);
                continue;
            }
            byRole.set(role, {
                role,
                method: "email_password",
                email: g.email,
                value: g.password,
                loginUrl,
                emailEnv: g.emailEnv,
                passwordEnv: g.passwordEnv,
            });
        } else if (g.token) {
            const schemeMatch = g.token.match(/^([A-Za-z]{1,16})\s+(.+)$/);
            byRole.set(role, {
                role,
                method: "header_token",
                header: g.header || "Authorization",
                scheme: schemeMatch ? schemeMatch[1] : undefined,
                service: g.service || "web",
                value: schemeMatch ? schemeMatch[2].trim() : g.token,
                tokenEnv: g.tokenEnv,
            });
        } else {
            invalidLines.push(...g.lines);
        }
    }

    return {
        entries: Array.from(byRole.values()),
        invalidLines: Array.from(new Set(invalidLines)).sort((a, b) => a - b),
    };
}

function applies(scope: string, kind: string) {
    if (scope === "e2e" || kind === "secret") return "Next Run";
    return "Requires setup";
}

function Grid({
    headings,
    children,
}: {
    headings: string[];
    children: ReactNode;
}) {
    return (
        <TableContainer>
            <Table>
                <TableHeader>
                    <TableRow>
                        {headings.map((h, i) => (
                            <TableHead
                                key={h}
                                className={
                                    i === headings.length - 1
                                        ? "text-right"
                                        : undefined
                                }>
                                {h}
                            </TableHead>
                        ))}
                    </TableRow>
                </TableHeader>
                <TableBody>{children}</TableBody>
            </Table>
        </TableContainer>
    );
}

export function EnvironmentConfigurationPanels({
    id,
    canEdit,
}: {
    id: string;
    canEdit: boolean;
}) {
    const { query, save, isPending } = useEnvironmentConfiguration(id);
    const [editor, setEditor] = useState<Editor>();
    const [bulkEnvOpen, setBulkEnvOpen] = useState(false);
    const [bulkAccountsOpen, setBulkAccountsOpen] = useState(false);
    const data = query.data;

    if (!data) {
        return (
            <RuntimeSection title="Variables & Secrets">
                {query.isError ? (
                    <div className="flex items-center justify-between gap-3 rounded-xl border border-danger/30 bg-danger/5 px-4 py-3 text-xs">
                        <span className="text-text-secondary">
                            Could not load environment configuration.
                        </span>
                        <Button
                            size="xs"
                            variant="secondary"
                            onClick={() => query.refetch()}>
                            Retry loading configuration
                        </Button>
                    </div>
                ) : (
                    <div className="flex flex-col gap-2" aria-busy="true">
                        <span className="sr-only">Loading configuration…</span>
                        <Skeleton className="h-9 w-full rounded-lg" />
                        <Skeleton className="h-9 w-full rounded-lg" />
                    </div>
                )}
            </RuntimeSection>
        );
    }

    const owner = canEdit && data.canManageCredentials;

    const actions = (
        collection: Editor["collection"],
        row: Variable | Account,
        secret: boolean,
        inherited?: string,
    ) => {
        if (!canEdit || ((secret || collection === "accounts") && !owner))
            return null;
        // A login command row is kept only to be read and deleted: nothing runs it and the API refuses to save it.
        const legacy = "method" in row && row.method === "login_command";
        const ops = [
            ...(legacy ? [] : (["edit"] as const)),
            ...(row.id && secret ? (["rotate"] as const) : []),
            ...(row.id ? (["delete"] as const) : []),
        ] as const;
        return (
            <div className="flex items-center justify-end gap-1">
                {ops.map((operation) => {
                    const label =
                        operation === "rotate"
                            ? "kind" in row
                                ? "Rotate secret"
                                : row.method === "email_password"
                                  ? "Rotate password"
                                  : "Rotate token"
                            : operation === "delete"
                              ? "Delete"
                              : "Edit";
                    return (
                        <button
                            key={operation}
                            type="button"
                            onClick={() =>
                                setEditor({
                                    collection,
                                    operation,
                                    row,
                                    inherited,
                                })
                            }
                            className={
                                operation === "delete"
                                    ? "text-text-tertiary hover:bg-danger/10 hover:text-danger cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors"
                                    : "text-text-secondary hover:bg-card-lv2 hover:text-text-primary cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors"
                            }>
                            {label}
                        </button>
                    );
                })}
            </div>
        );
    };

    const addButton = (collection: Editor["collection"], label: string) => (
        <Button
            size="xs"
            variant="secondary"
            onClick={() => setEditor({ collection, operation: "add" })}>
            <PlusIcon aria-hidden className="size-3.5" />
            {label}
        </Button>
    );

    const inherited = data.inheritedVariables.filter(
        (v) =>
            !data.variables.some(
                (r) =>
                    r.name === v.name &&
                    (r.scope === v.scope || r.scope === "both"),
            ),
    );
    const variables = [...data.variables, ...inherited] as Variable[];
    const inheritedRoleEntries = Object.entries(data.inheritedRoles).filter(
        ([role]) => !data.accounts.some((r) => r.role === role),
    );
    const hasVariables = variables.length > 0 || data.shared.length > 0;
    const hasAccounts =
        data.accounts.length > 0 || inheritedRoleEntries.length > 0;

    return (
        <>
            <RuntimeSection
                title="Variables & Secrets"
                aside={
                    canEdit && (
                        <div className="flex items-center gap-2">
                            <Button
                                size="xs"
                                variant="secondary"
                                onClick={() => setBulkEnvOpen(true)}>
                                <FileTextIcon aria-hidden className="size-3.5" />
                                Paste .env
                            </Button>
                            {addButton("variables", "Add variable")}
                        </div>
                    )
                }>
                {hasVariables ? (
                    <Grid
                        headings={[
                            "Name",
                            "Value",
                            "Scope",
                            "Source",
                            "Applies",
                            "Actions",
                        ]}>
                        {variables.map((row) => (
                            <TableRow key={row.id ?? row.scope + row.name}>
                                <TableCell>
                                    <code className="text-text-primary font-mono text-xs font-medium">
                                        {row.name}
                                    </code>
                                </TableCell>
                                <TableCell>
                                    {row.kind === "secret" ? (
                                        <StatusChip tone="neutral">
                                            Value set
                                        </StatusChip>
                                    ) : (
                                        <span className="text-text-secondary block max-w-48 truncate font-mono text-xs">
                                            {row.plainValue}
                                        </span>
                                    )}
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary text-xs">
                                        {scopeNames[row.scope]}
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-tertiary text-xs">
                                        {row.id
                                            ? "Environment"
                                            : `Recipe · ${data.recipeSource}`}
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <span className="text-text-secondary text-xs">
                                            {applies(row.scope, row.kind)}
                                        </span>
                                        {row.id &&
                                            row.kind === "plain" &&
                                            row.scope !== "e2e" &&
                                            data.setupStatus && (
                                                <StatusChip
                                                    tone={
                                                        data.setupStatus.failed
                                                            ? "danger"
                                                            : "neutral"
                                                    }>
                                                    {data.setupStatus.active ===
                                                    data.setupStatus.requested
                                                        ? "Active"
                                                        : data.setupStatus
                                                                .failed
                                                          ? "Setup failed · previous revision active"
                                                          : "Pending setup"}
                                                </StatusChip>
                                            )}
                                    </div>
                                </TableCell>
                                <TableCell>
                                    {actions(
                                        "variables",
                                        row,
                                        row.kind === "secret",
                                        data.inheritedVariables
                                            .filter(
                                                (v) =>
                                                    v.name === row.name &&
                                                    (row.scope === "both" ||
                                                        row.scope === v.scope),
                                            )
                                            .map(
                                                (v) =>
                                                    `${scopeNames[v.scope]} = ${v.plainValue}`,
                                            )
                                            .join(", "),
                                    )}
                                </TableCell>
                            </TableRow>
                        ))}
                        {data.shared.map((row) => (
                            <TableRow key={row.name}>
                                <TableCell>
                                    <code className="text-text-primary font-mono text-xs font-medium">
                                        {row.name}
                                    </code>
                                </TableCell>
                                <TableCell>
                                    <StatusChip tone="neutral">
                                        Value set
                                    </StatusChip>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary text-xs">
                                        HTTPS · {row.hosts.join(", ")}
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <StatusChip tone="neutral">
                                        Org shared
                                    </StatusChip>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary text-xs">
                                        Next Run
                                    </span>
                                </TableCell>
                                <TableCell />
                            </TableRow>
                        ))}
                    </Grid>
                ) : (
                    <div className="border-card-lv3/50 bg-card-lv2/30 flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-5 py-6 text-center">
                        <KeyRoundIcon
                            aria-hidden
                            className="text-text-tertiary size-5"
                        />
                        <p className="text-text-primary text-sm font-medium">
                            No variables or secrets configured
                        </p>
                        <p className="text-text-secondary max-w-md text-xs">
                            Add plain environment variables or sealed secrets
                            scoped to your app, Flows, or both without editing
                            YAML.
                        </p>
                    </div>
                )}
            </RuntimeSection>

            <RuntimeSection
                title="Test Accounts & Auth"
                aside={
                    owner && (
                        <Button
                            size="xs"
                            variant="secondary"
                            onClick={() => setBulkAccountsOpen(true)}>
                            <FileTextIcon aria-hidden className="size-3.5" />
                            Edit accounts
                        </Button>
                    )
                }>
                {hasAccounts ? (
                    <Grid
                        headings={[
                            "Role",
                            "Method",
                            "Target / mapping",
                            "Used by",
                            "Status",
                            "Actions",
                        ]}>
                        {data.accounts.map((row) => (
                            <TableRow key={row.id}>
                                <TableCell>
                                    <code className="text-text-primary font-mono text-xs font-semibold">
                                        {row.role}
                                    </code>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary text-xs">
                                        {methods[row.method]}
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary block max-w-64 truncate font-mono text-xs">
                                        {[
                                            row.service,
                                            row.header,
                                            row.emailEnv,
                                            row.passwordEnv,
                                            row.tokenEnv,
                                            row.loginUrl,
                                        ]
                                            .filter(Boolean)
                                            .join(" · ") || "—"}
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary text-xs">
                                        {row.method === "header_token"
                                            ? row.tokenEnv
                                                ? "Probes, Flows"
                                                : "Probes"
                                            : row.method === "login_command"
                                              ? "—"
                                              : row.emailEnv || row.passwordEnv
                                                ? "Probes, Flows"
                                                : "Probes"}
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        {(row.emailEnv ||
                                            row.passwordEnv ||
                                            row.tokenEnv) && (
                                            <StatusChip tone="success">
                                                Flows ready
                                            </StatusChip>
                                        )}
                                        {row.method === "header_token" && (
                                            <StatusChip tone="success">
                                                Probes ready
                                            </StatusChip>
                                        )}
                                        {row.method === "login_command" && (
                                            <span title="Delete it and add an Email & Password account: Kody learns how to sign in">
                                                <StatusChip tone="neutral">
                                                    Not used by Runs
                                                </StatusChip>
                                            </span>
                                        )}
                                        {row.method === "email_password" &&
                                            loginChip("login" in row ? row.login : undefined)}
                                    </div>
                                </TableCell>
                                <TableCell>
                                    {actions(
                                        "accounts",
                                        row,
                                        row.method !== "login_command" &&
                                            !row.variableId,
                                    )}
                                </TableCell>
                            </TableRow>
                        ))}
                        {inheritedRoleEntries.map(([role, r]) => (
                            <TableRow key={role}>
                                <TableCell>
                                    <code className="text-text-primary font-mono text-xs font-semibold">
                                        {role}
                                    </code>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary text-xs">
                                        Header / Token
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary font-mono text-xs">
                                        {r.service} · {r.header} · {r.env}
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-secondary text-xs">
                                        Probes
                                    </span>
                                </TableCell>
                                <TableCell>
                                    <span className="text-text-tertiary text-xs">
                                        Recipe · {data.recipeSource}
                                    </span>
                                </TableCell>
                                <TableCell />
                            </TableRow>
                        ))}
                    </Grid>
                ) : (
                    <div className="border-card-lv3/50 bg-card-lv2/30 flex flex-col items-center justify-center gap-2 rounded-xl border border-dashed px-5 py-6 text-center">
                        <UserCheckIcon
                            aria-hidden
                            className="text-text-tertiary size-5"
                        />
                        <p className="text-text-primary text-sm font-medium">
                            No test accounts configured
                        </p>
                        <p className="text-text-secondary max-w-md text-xs">
                            Bind named test identities like{" "}
                            <code className="font-mono">admin</code> or{" "}
                            <code className="font-mono">member</code> so Flows
                            and probes can authenticate without putting
                            credentials in Git.
                        </p>
                    </div>
                )}
            </RuntimeSection>

            {editor && (
                <BindingDialog
                    editor={editor}
                    secrets={data.variables.filter((v) => v.kind === "secret")}
                    owner={owner}
                    busy={isPending}
                    close={() => setEditor(undefined)}
                    save={async (body) => {
                        const { operation, collection, row } = editor;
                        const path =
                            "/" +
                            collection +
                            (row?.id ? "/" + row.id : "") +
                            (operation === "rotate" ? "/rotate" : "");
                        const method =
                            operation === "delete"
                                ? "DELETE"
                                : operation === "edit" && row?.id
                                  ? "PATCH"
                                  : "POST";
                        try {
                            await save({
                                path,
                                method,
                                body: { ...body, version: row?.version },
                            });
                            setEditor(undefined);
                            toast({
                                variant: "success",
                                title: "Configuration saved",
                            });
                        } catch (error) {
                            toast({
                                variant: "danger",
                                title: "Couldn’t save configuration",
                                description: isBlockedBeforeApi(error)
                                    ? BLOCKED_BEFORE_API_MESSAGE
                                    : "Check the fields and reload if the binding has changed.",
                            });
                        }
                    }}
                />
            )}
            {bulkEnvOpen && (
                <BulkEnvDialog
                    existing={data.variables}
                    owner={owner}
                    close={() => setBulkEnvOpen(false)}
                    saveEntry={async ({ name, value, kind, scope, existingRow }) => {
                        if (existingRow?.id) {
                            if (existingRow.kind === "secret") {
                                await save({
                                    path: `/variables/${existingRow.id}/rotate`,
                                    method: "POST",
                                    body: { value, version: existingRow.version },
                                });
                            } else {
                                await save({
                                    path: `/variables/${existingRow.id}`,
                                    method: "PATCH",
                                    body: {
                                        name,
                                        kind: "plain",
                                        scope,
                                        plainValue: value,
                                        version: existingRow.version,
                                    },
                                });
                            }
                            return;
                        }
                        await save({
                            path: "/variables",
                            method: "POST",
                            body:
                                kind === "secret"
                                    ? { name, kind: "secret", scope, value }
                                    : { name, kind: "plain", scope, plainValue: value },
                        });
                    }}
                />
            )}
            {bulkAccountsOpen && (
                <BulkAccountsDialog
                    existing={data.accounts}
                    close={() => setBulkAccountsOpen(false)}
                    saveEntry={async (entry, existingRow) => {
                        const baseBody =
                            entry.method === "header_token"
                                ? {
                                      role: entry.role,
                                      method: entry.method,
                                      header: entry.header,
                                      scheme: entry.scheme ?? "",
                                      service: entry.service,
                                      tokenEnv: entry.tokenEnv ?? "",
                                  }
                                : {
                                      role: entry.role,
                                      method: entry.method,
                                      loginUrl: entry.loginUrl,
                                      email: entry.email,
                                      emailEnv: entry.emailEnv ?? "",
                                      passwordEnv: entry.passwordEnv ?? "",
                                  };
                        if (existingRow?.id) {
                            await save({
                                path: `/accounts/${existingRow.id}`,
                                method: "PATCH",
                                body: {
                                    ...baseBody,
                                    version: existingRow.version,
                                },
                            });
                            if (entry.value) {
                                await save({
                                    path: `/accounts/${existingRow.id}/rotate`,
                                    method: "POST",
                                    body: {
                                        value: entry.value,
                                        version:
                                            (existingRow.version ?? 0) + 1,
                                    },
                                });
                            }
                            return;
                        }
                        await save({
                            path: "/accounts",
                            method: "POST",
                            body: { ...baseBody, value: entry.value },
                        });
                    }}
                />
            )}
        </>
    );
}

function BindingDialog({
    editor,
    secrets,
    owner,
    busy,
    close,
    save,
}: {
    editor: Editor;
    secrets: Variable[];
    owner: boolean;
    busy: boolean;
    close(): void;
    save(body: object): Promise<void>;
}) {
    const { row, collection, operation } = editor;
    const variable = row && "kind" in row ? row : undefined;
    const account = row && "method" in row ? row : undefined;
    const [variableId, setVariableId] = useState(account?.variableId ?? "");
    const [kind, setKind] = useState(variable?.kind ?? "plain");
    const [scope, setScope] = useState(variable?.scope ?? "e2e");
    const [method, setMethod] = useState(account?.method ?? "email_password");
    const identity =
        variable?.name ??
        account?.role ??
        (collection === "variables" ? "variable" : "test account");
    const editing = operation === "add" || operation === "edit";

    const field = (
        name: string,
        label: string,
        value?: string | null,
        required = false,
        type = "text",
        placeholder?: string,
    ) => (
        <label className="grid gap-1.5 text-xs">
            <span className="text-text-secondary font-medium">{label}</span>
            <Input
                name={name}
                defaultValue={value ?? ""}
                type={type}
                required={required}
                placeholder={placeholder}
                autoComplete={type === "password" ? "new-password" : "off"}
            />
        </label>
    );

    const submit = (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        const body = Object.fromEntries(new FormData(event.currentTarget));
        if (editing)
            Object.assign(
                body,
                collection === "variables" ? { kind, scope } : { method },
            );
        save(body).catch(() => undefined);
    };

    const impactText =
        collection === "variables"
            ? scope === "both" && kind === "plain"
                ? "App and Flows switch together after setup succeeds."
                : `${scopeNames[scope]} · takes effect on ${applies(scope, kind).toLowerCase()}.`
            : method === "header_token"
              ? "Probes and mapped Flows use this identity."
              : "Kody signs in with this account when a Run's tests use this role, inside the isolated machine. The password never leaves it.";

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open && !busy) close();
            }}>
            <DialogContent className="max-h-[85vh] overflow-auto sm:max-w-lg">
                <DialogTitle>
                    {operation[0].toUpperCase() + operation.slice(1)} {identity}
                </DialogTitle>
                <DialogDescription className="border-card-lv3/50 bg-card-lv2/55 rounded-lg border px-3 py-2 text-xs">
                    {impactText}
                    {operation === "delete" && editor.inherited
                        ? ` Removing this override restores ${editor.inherited}.`
                        : ""}
                </DialogDescription>
                <form className="grid gap-3.5 pt-1" onSubmit={submit}>
                    {editing && collection === "variables" && (
                        <>
                            {field(
                                "name",
                                "Name",
                                variable?.name,
                                true,
                                "text",
                                "e.g. E2E_BASE_URL",
                            )}
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                <label className="grid gap-1.5 text-xs">
                                    <span className="text-text-secondary font-medium">
                                        Kind
                                    </span>
                                    <select
                                        aria-label="Kind"
                                        value={kind}
                                        disabled={!!row?.id}
                                        onChange={(e) =>
                                            setKind(
                                                e.target.value as typeof kind,
                                            )
                                        }
                                        className={SELECT_CLASS}>
                                        <option value="plain">Plain</option>
                                        {owner && (
                                            <option value="secret">
                                                Secret (write-only)
                                            </option>
                                        )}
                                    </select>
                                </label>
                                <label className="grid gap-1.5 text-xs">
                                    <span className="text-text-secondary font-medium">
                                        Scope
                                    </span>
                                    <select
                                        aria-label="Scope"
                                        value={scope}
                                        onChange={(e) =>
                                            setScope(
                                                e.target.value as typeof scope,
                                            )
                                        }
                                        className={SELECT_CLASS}>
                                        {Object.entries(scopeNames).map(
                                            ([k, label]) => (
                                                <option key={k} value={k}>
                                                    {label}
                                                </option>
                                            ),
                                        )}
                                    </select>
                                </label>
                            </div>
                            {kind === "plain" &&
                                field(
                                    "plainValue",
                                    "Value",
                                    variable?.plainValue,
                                )}
                        </>
                    )}
                    {editing && collection === "accounts" && (
                        <>
                            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                {field(
                                    "role",
                                    "Role",
                                    account?.role,
                                    true,
                                    "text",
                                    "admin",
                                )}
                                <label className="grid gap-1.5 text-xs">
                                    <span className="text-text-secondary font-medium">
                                        Method
                                    </span>
                                    <select
                                        aria-label="Method"
                                        value={method}
                                        disabled={!!row?.id}
                                        onChange={(e) =>
                                            setMethod(
                                                e.target.value as typeof method,
                                            )
                                        }
                                        className={SELECT_CLASS}>
                                        {[
                                            ...selectableMethods,
                                            ...(account?.method ===
                                            "login_command"
                                                ? (["login_command"] as const)
                                                : []),
                                        ].map((k) => (
                                            <option key={k} value={k}>
                                                {methods[k]}
                                            </option>
                                        ))}
                                    </select>
                                </label>
                            </div>
                            {method === "email_password" && (
                                <>
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        {field(
                                            "loginUrl",
                                            "Login URL",
                                            account?.loginUrl,
                                            true,
                                            "text",
                                            "/login",
                                        )}
                                        {field(
                                            "email",
                                            "Email",
                                            account?.email,
                                            true,
                                            "email",
                                            "qa@company.com",
                                        )}
                                    </div>
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        {field(
                                            "emailEnv",
                                            "Flow email env var",
                                            account?.emailEnv,
                                            false,
                                            "text",
                                            "E2E_ADMIN_EMAIL",
                                        )}
                                        {field(
                                            "passwordEnv",
                                            "Flow password env var",
                                            account?.passwordEnv,
                                            false,
                                            "text",
                                            "E2E_ADMIN_PASSWORD",
                                        )}
                                    </div>
                                </>
                            )}
                            {method === "header_token" && (
                                <>
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        {field(
                                            "header",
                                            "Header",
                                            account?.header,
                                            true,
                                            "text",
                                            "Authorization",
                                        )}
                                        {field(
                                            "service",
                                            "Target service",
                                            account?.service,
                                            true,
                                            "text",
                                            "api",
                                        )}
                                    </div>
                                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                                        {field(
                                            "scheme",
                                            "Scheme",
                                            account?.scheme,
                                            false,
                                            "text",
                                            "Bearer",
                                        )}
                                        {field(
                                            "tokenEnv",
                                            "Flow token env var",
                                            account?.tokenEnv,
                                            false,
                                            "text",
                                            "E2E_ADMIN_TOKEN",
                                        )}
                                    </div>
                                </>
                            )}
                            {method !== "login_command" &&
                                secrets.length > 0 && (
                                    <label className="grid gap-1.5 text-xs">
                                        <span className="text-text-secondary font-medium">
                                            Credential source
                                        </span>
                                        <select
                                            name="variableId"
                                            value={variableId}
                                            onChange={(e) =>
                                                setVariableId(e.target.value)
                                            }
                                            className={SELECT_CLASS}>
                                            <option value="">
                                                Dedicated account credential
                                            </option>
                                            {secrets.map((v) => (
                                                <option key={v.id} value={v.id}>
                                                    Reuse secret: {v.name}
                                                </option>
                                            ))}
                                        </select>
                                    </label>
                                )}
                            {method === "login_command" &&
                                field(
                                    "loginCommand",
                                    "Login command",
                                    account?.loginCommand,
                                    true,
                                )}
                        </>
                    )}
                    {(operation === "rotate" ||
                        (editing &&
                            (collection === "variables"
                                ? !row?.id && kind === "secret"
                                : method !== "login_command" &&
                                  !variableId &&
                                  (!row?.id || account?.variableId)))) &&
                        field(
                            "value",
                            collection === "variables"
                                ? "Secret value"
                                : method === "header_token"
                                  ? "Token"
                                  : "Password",
                            null,
                            true,
                            "password",
                        )}
                    <DialogFooter className="pt-2">
                        <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={close}
                            disabled={busy}>
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            size="sm"
                            variant="primary"
                            disabled={busy}>
                            {operation === "delete" ? "Delete" : "Save"}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

function BulkEnvDialog({
    existing,
    owner,
    close,
    saveEntry,
}: {
    existing: Variable[];
    owner: boolean;
    close(): void;
    saveEntry(entry: {
        name: string;
        value: string;
        kind: "plain" | "secret";
        scope: keyof typeof scopeNames;
        existingRow?: Variable;
    }): Promise<void>;
}) {
    const [raw, setRaw] = useState("");
    const [kind, setKind] = useState<"plain" | "secret">("plain");
    const [scope, setScope] = useState<keyof typeof scopeNames>("both");
    const [saving, setSaving] = useState<{ done: number; total: number }>();

    const parsed = parseDotEnv(raw);
    const byName = new Map(existing.map((v) => [v.name, v]));
    const updates = parsed.entries.filter((e) => byName.has(e.name));
    const additions = parsed.entries.length - updates.length;
    const blockedSecrets = updates.filter(
        (e) => byName.get(e.name)?.kind === "secret" && !owner,
    );
    const canSubmit =
        !saving &&
        parsed.entries.length > 0 &&
        parsed.invalidLines.length === 0 &&
        blockedSecrets.length === 0;

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!canSubmit) return;
        const total = parsed.entries.length;
        const failed: string[] = [];
        let blocked = false;
        setSaving({ done: 0, total });
        for (let i = 0; i < total; i++) {
            const entry = parsed.entries[i];
            try {
                await saveEntry({
                    name: entry.name,
                    value: entry.value,
                    kind,
                    scope,
                    existingRow: byName.get(entry.name),
                });
            } catch (error) {
                failed.push(entry.name);
                blocked ||= isBlockedBeforeApi(error);
            }
            setSaving({ done: i + 1, total });
        }
        setSaving(undefined);
        if (failed.length === 0) {
            close();
            toast({
                variant: "success",
                title: `Saved ${total} ${total === 1 ? "variable" : "variables"}`,
            });
            return;
        }
        toast({
            variant: "danger",
            title: `Saved ${total - failed.length} of ${total} variables`,
            description: `Failed: ${failed.slice(0, 5).join(", ")}${failed.length > 5 ? "…" : ""}${blocked ? `. ${BLOCKED_BEFORE_API_MESSAGE}` : ""}`,
        });
    };

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open && !saving) close();
            }}>
            <DialogContent className="max-h-[85vh] overflow-auto sm:max-w-2xl">
                <DialogTitle>Paste .env</DialogTitle>
                <DialogDescription className="text-text-secondary text-xs">
                    One <code>KEY=VALUE</code> per line. Existing keys are
                    updated in place.
                </DialogDescription>
                <form className="grid gap-3.5 pt-1" onSubmit={handleSubmit}>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                        <label className="grid gap-1.5 text-xs">
                            <span className="text-text-secondary font-medium">
                                Default kind (new keys)
                            </span>
                            <select
                                aria-label="Default kind"
                                value={kind}
                                disabled={!!saving}
                                onChange={(e) =>
                                    setKind(e.target.value as "plain" | "secret")
                                }
                                className={SELECT_CLASS}>
                                <option value="plain">Plain</option>
                                {owner && (
                                    <option value="secret">
                                        Secret (write-only)
                                    </option>
                                )}
                            </select>
                        </label>
                        <label className="grid gap-1.5 text-xs">
                            <span className="text-text-secondary font-medium">
                                Scope
                            </span>
                            <select
                                aria-label="Bulk scope"
                                value={scope}
                                disabled={!!saving}
                                onChange={(e) =>
                                    setScope(
                                        e.target.value as keyof typeof scopeNames,
                                    )
                                }
                                className={SELECT_CLASS}>
                                {Object.entries(scopeNames).map(
                                    ([k, label]) => (
                                        <option key={k} value={k}>
                                            {label}
                                        </option>
                                    ),
                                )}
                            </select>
                        </label>
                    </div>

                    <label className="grid gap-1.5 text-xs">
                        <span className="text-text-secondary font-medium">
                            .env content
                        </span>
                        <textarea
                            aria-label=".env content"
                            rows={10}
                            disabled={!!saving}
                            value={raw}
                            onChange={(e) => setRaw(e.target.value)}
                            placeholder={
                                "# Paste your .env here\nDATABASE_URL=postgresql://...\nE2E_ADMIN_EMAIL=qa@company.com\nE2E_ADMIN_PASSWORD=..."
                            }
                            spellCheck={false}
                            className="border-card-lv3/60 bg-card-lv2 text-text-primary placeholder:text-text-tertiary focus:border-primary-light/60 w-full rounded-lg border p-3 font-mono text-xs leading-relaxed outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                        />
                    </label>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                        {parsed.entries.length > 0 ? (
                            <span className="text-text-secondary">
                                {parsed.entries.length}{" "}
                                {parsed.entries.length === 1
                                    ? "variable"
                                    : "variables"}{" "}
                                parsed · {additions} new · {updates.length}{" "}
                                {updates.length === 1 ? "update" : "updates"}
                            </span>
                        ) : (
                            <span className="text-text-tertiary">
                                Paste one KEY=VALUE pair per line
                            </span>
                        )}
                        {parsed.invalidLines.length > 0 && (
                            <span className="text-danger font-medium">
                                Invalid syntax on{" "}
                                {parsed.invalidLines.length === 1
                                    ? `line ${parsed.invalidLines[0]}`
                                    : `lines ${parsed.invalidLines.slice(0, 5).join(", ")}`}
                            </span>
                        )}
                        {blockedSecrets.length > 0 && (
                            <span className="text-danger font-medium">
                                Cannot rotate secret{" "}
                                {blockedSecrets.map((b) => b.name).join(", ")}{" "}
                                without credential access
                            </span>
                        )}
                    </div>

                    <DialogFooter className="pt-2">
                        <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={close}
                            disabled={!!saving}>
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            size="sm"
                            variant="primary"
                            disabled={!canSubmit}>
                            {saving
                                ? `Saving ${saving.done} / ${saving.total}…`
                                : `Save ${parsed.entries.length || ""} ${parsed.entries.length === 1 ? "variable" : "variables"}`.trim()}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}

function BulkAccountsDialog({
    existing,
    close,
    saveEntry,
}: {
    existing: Account[];
    close(): void;
    saveEntry(
        entry: ParsedAccountEntry,
        existingRow?: Account,
    ): Promise<void>;
}) {
    const [raw, setRaw] = useState("");
    const [saving, setSaving] = useState<{ done: number; total: number }>();

    const parsed = parseAccountsBlock(raw);
    const byRole = new Map(existing.map((a) => [a.role, a]));
    const updates = parsed.entries.filter((e) => byRole.has(e.role));
    const additions = parsed.entries.length - updates.length;
    // A login command row cannot be saved again (nothing runs it): it is deleted and added back as Email & Password.
    const legacy = updates
        .filter((e) => byRole.get(e.role)?.method === "login_command")
        .map((e) => e.role);
    const canSubmit =
        !saving &&
        parsed.entries.length > 0 &&
        parsed.invalidLines.length === 0 &&
        legacy.length === 0;

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        if (!canSubmit) return;
        const total = parsed.entries.length;
        const failed: string[] = [];
        let blocked = false;
        setSaving({ done: 0, total });
        for (let i = 0; i < total; i++) {
            const entry = parsed.entries[i];
            try {
                await saveEntry(entry, byRole.get(entry.role));
            } catch (error) {
                failed.push(entry.role);
                blocked ||= isBlockedBeforeApi(error);
            }
            setSaving({ done: i + 1, total });
        }
        setSaving(undefined);
        if (failed.length === 0) {
            close();
            toast({
                variant: "success",
                title: `Saved ${total} ${total === 1 ? "test account" : "test accounts"}`,
            });
            return;
        }
        toast({
            variant: "danger",
            title: `Saved ${total - failed.length} of ${total} accounts`,
            description: `Failed: ${failed.slice(0, 5).join(", ")}${failed.length > 5 ? "…" : ""}${blocked ? `. ${BLOCKED_BEFORE_API_MESSAGE}` : ""}`,
        });
    };

    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open && !saving) close();
            }}>
            <DialogContent className="max-h-[85vh] overflow-auto sm:max-w-2xl">
                <DialogTitle>Test accounts</DialogTitle>
                <DialogDescription className="text-text-secondary text-xs">
                    Paste <code>.env</code> keys or one role per line. Passwords
                    and tokens are stored write-only.
                </DialogDescription>
                <form className="grid gap-3.5 pt-1" onSubmit={handleSubmit}>
                    <label className="grid gap-1.5 text-xs">
                        <span className="text-text-secondary font-medium">
                            Accounts block
                        </span>
                        <textarea
                            aria-label="Accounts block"
                            rows={9}
                            disabled={!!saving}
                            value={raw}
                            onChange={(e) => setRaw(e.target.value)}
                            placeholder={
                                "ADMIN_EMAIL=qa@company.com\nADMIN_PASSWORD=secret\nADMIN_LOGIN_URL=/login"
                            }
                            spellCheck={false}
                            className="border-card-lv3/60 bg-card-lv2 text-text-primary placeholder:text-text-tertiary focus:border-primary-light/60 w-full rounded-lg border p-3 font-mono text-xs leading-relaxed outline-none transition-colors disabled:cursor-not-allowed disabled:opacity-60"
                        />
                    </label>

                    {parsed.entries.length > 0 && (
                        <div className="border-card-lv3/50 bg-card-lv2/40 flex flex-col gap-1.5 rounded-lg border p-2.5 text-xs">
                            <span className="text-text-secondary font-medium">
                                {parsed.entries.length}{" "}
                                {parsed.entries.length === 1
                                    ? "account"
                                    : "accounts"}{" "}
                                ready · {additions} new · {updates.length}{" "}
                                {updates.length === 1 ? "update" : "updates"}
                            </span>
                            <div className="flex flex-wrap gap-1.5">
                                {parsed.entries.map((entry) => (
                                    <span
                                        key={entry.role}
                                        className="border-card-lv3/60 bg-card-lv1 text-text-secondary inline-flex items-center gap-1.5 rounded-md border px-2 py-1 font-mono text-[11px]">
                                        <strong className="text-text-primary">
                                            {entry.role}
                                        </strong>
                                        <span>·</span>
                                        <span>{methods[entry.method]}</span>
                                        {entry.email && (
                                            <span>· {entry.email}</span>
                                        )}
                                        {entry.loginUrl && (
                                            <span>· {entry.loginUrl}</span>
                                        )}
                                        {entry.header && (
                                            <span>
                                                · {entry.header} ({entry.service}
                                                )
                                            </span>
                                        )}
                                    </span>
                                ))}
                            </div>
                        </div>
                    )}

                    {legacy.length > 0 && (
                        <span className="text-danger text-xs font-medium">
                            {legacy.join(", ")}{" "}
                            {legacy.length === 1 ? "uses" : "use"} a login
                            command: delete{" "}
                            {legacy.length === 1 ? "it" : "them"} first, then
                            add {legacy.length === 1 ? "it" : "them"} as Email
                            &amp; Password
                        </span>
                    )}

                    {parsed.invalidLines.length > 0 && (
                        <span className="text-danger text-xs font-medium">
                            Could not parse{" "}
                            {parsed.invalidLines.length === 1
                                ? `line ${parsed.invalidLines[0]}`
                                : `lines ${parsed.invalidLines.slice(0, 5).join(", ")}`}
                        </span>
                    )}

                    <DialogFooter className="pt-2">
                        <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={close}
                            disabled={!!saving}>
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            size="sm"
                            variant="primary"
                            disabled={!canSubmit}>
                            {saving
                                ? `Saving ${saving.done} / ${saving.total}…`
                                : `Save ${parsed.entries.length || ""} ${parsed.entries.length === 1 ? "account" : "accounts"}`.trim()}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
