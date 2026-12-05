"use client";

import { useState, type FormEvent, type ReactNode } from "react";
import { RuntimeSection } from "@components/runtime/section";
import { StatusChip } from "@components/runtime/status-chip";
import { Button } from "@components/ui/button";
import {
    Dialog,
    DialogContent,
    DialogTitle,
    DialogFooter,
    DialogDescription,
} from "@components/ui/dialog";
import { Input } from "@components/ui/input";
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
import type {
    AccountFields,
    BindingMetadata,
    VariableFields,
} from "@libs/runtime/contracts/views/environment-configuration";
import { useEnvironmentConfiguration } from "@services/runtime/configuration.query";

type Variable = VariableFields & Partial<BindingMetadata>;
type Account = AccountFields & Partial<BindingMetadata>;
type Editor = {
    collection: "variables" | "accounts";
    operation: "add" | "edit" | "delete" | "rotate";
    row?: Variable | Account;
    inherited?: string;
};
const scopeNames = { app: "App", e2e: "E2E Suite", both: "Both" };
const methods = {
    email_password: "Email & Password",
    header_token: "Header / Token",
    login_command: "Login command",
};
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
                        {headings.map((h) => (
                            <TableHead key={h}>{h}</TableHead>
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
    const data = query.data;
    if (!data)
        return (
            <RuntimeSection title="Variables & Secrets">
                {query.isError ? (
                    <Button
                        size="sm"
                        variant="secondary"
                        onClick={() => query.refetch()}
                    >
                        Retry loading configuration
                    </Button>
                ) : (
                    "Loading configuration…"
                )}
            </RuntimeSection>
        );
    const owner = canEdit && data.canManageCredentials;
    const actions = (
        collection: Editor["collection"],
        row: Variable | Account,
        secret: boolean,
        inherited?: string,
    ) => {
        if (!canEdit || ((secret || collection === "accounts") && !owner))
            return null;
        return (
            <div className="flex gap-1">
                {(
                    [
                        "edit",
                        ...(row.id && secret ? (["rotate"] as const) : []),
                        ...(row.id ? (["delete"] as const) : []),
                    ] as const
                ).map((operation) => (
                    <Button
                        key={operation}
                        size="xs"
                        variant="secondary"
                        onClick={() =>
                            setEditor({ collection, operation, row, inherited })
                        }
                    >
                        {operation === "rotate"
                            ? "kind" in row
                                ? "Rotate secret"
                                : row.method === "email_password"
                                  ? "Rotate password"
                                  : "Rotate token"
                            : operation === "delete"
                              ? "Delete"
                              : "Edit"}
                    </Button>
                ))}
            </div>
        );
    };
    const add = (collection: Editor["collection"]) => (
        <Button
            size="sm"
            variant="secondary"
            onClick={() => setEditor({ collection, operation: "add" })}
        >
            Add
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
    return (
        <>
            <RuntimeSection
                title="Variables & Secrets"
                aside={canEdit && add("variables")}
            >
                <Grid
                    headings={[
                        "Name",
                        "Value",
                        "Scope",
                        "Source",
                        "Applies",
                        "Actions",
                    ]}
                >
                    {variables.map((row) => (
                        <TableRow key={row.id ?? row.scope + row.name}>
                            <TableCell>
                                <code>{row.name}</code>
                            </TableCell>
                            <TableCell>
                                {row.kind === "secret" ? (
                                    <StatusChip tone="neutral">
                                        Value set
                                    </StatusChip>
                                ) : (
                                    row.plainValue
                                )}
                            </TableCell>
                            <TableCell>{scopeNames[row.scope]}</TableCell>
                            <TableCell>
                                {row.id
                                    ? "Environment"
                                    : "Recipe · " + data.recipeSource}
                            </TableCell>
                            <TableCell>
                                {applies(row.scope, row.kind)}
                                {row.id &&
                                    row.kind === "plain" &&
                                    row.scope !== "e2e" &&
                                    data.setupStatus && (
                                        <StatusChip
                                            tone={
                                                data.setupStatus.failed
                                                    ? "danger"
                                                    : "neutral"
                                            }
                                        >
                                            {data.setupStatus.active ===
                                            data.setupStatus.requested
                                                ? "Active"
                                                : data.setupStatus.failed
                                                  ? "Setup failed · previous revision active"
                                                  : "Pending setup"}
                                        </StatusChip>
                                    )}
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
                                                scopeNames[v.scope] +
                                                " = " +
                                                v.plainValue,
                                        )
                                        .join(", "),
                                )}
                            </TableCell>
                        </TableRow>
                    ))}
                    {data.shared.map((row) => (
                        <TableRow key={row.name}>
                            <TableCell>
                                <code>{row.name}</code>
                            </TableCell>
                            <TableCell>
                                <StatusChip tone="neutral">
                                    Value set
                                </StatusChip>
                            </TableCell>
                            <TableCell>
                                HTTPS · {row.hosts.join(", ")}
                            </TableCell>
                            <TableCell>
                                <StatusChip tone="neutral">
                                    Org shared
                                </StatusChip>
                            </TableCell>
                            <TableCell>Next Run</TableCell>
                            <TableCell />
                        </TableRow>
                    ))}
                </Grid>
                {!variables.length && !data.shared.length && (
                    <p>No variables or secrets configured.</p>
                )}
            </RuntimeSection>
            <RuntimeSection
                title="Test Accounts / Auth"
                aside={owner && add("accounts")}
            >
                <Grid
                    headings={[
                        "Role",
                        "Method",
                        "Target / mapping",
                        "Consumers",
                        "Status",
                        "Actions",
                    ]}
                >
                    {data.accounts.map((row) => (
                        <TableRow key={row.id}>
                            <TableCell>{row.role}</TableCell>
                            <TableCell>{methods[row.method]}</TableCell>
                            <TableCell>
                                {[
                                    row.service,
                                    row.header,
                                    row.emailEnv,
                                    row.passwordEnv,
                                    row.tokenEnv,
                                    row.loginUrl,
                                ]
                                    .filter(Boolean)
                                    .join(" · ")}
                            </TableCell>
                            <TableCell>
                                {row.method === "header_token"
                                    ? row.tokenEnv
                                        ? "Agent Probes, E2E Suite"
                                        : "Agent Probes"
                                    : "E2E Suite"}
                            </TableCell>
                            <TableCell>
                                {(row.emailEnv ||
                                    row.passwordEnv ||
                                    row.tokenEnv) && (
                                    <StatusChip tone="success">
                                        E2E ready
                                    </StatusChip>
                                )}
                                {row.method === "login_command" && (
                                    <StatusChip tone="neutral">
                                        Recorded
                                    </StatusChip>
                                )}
                                {row.method !== "header_token" && (
                                    <StatusChip tone="neutral">
                                        Agent UI login: Phase 2
                                    </StatusChip>
                                )}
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
                    {Object.entries(data.inheritedRoles)
                        .filter(
                            ([role]) =>
                                !data.accounts.some((r) => r.role === role),
                        )
                        .map(([role, r]) => (
                            <TableRow key={role}>
                                <TableCell>{role}</TableCell>
                                <TableCell>Header / Token</TableCell>
                                <TableCell>
                                    {r.service} · {r.header} · {r.env}
                                </TableCell>
                                <TableCell>Agent Probes</TableCell>
                                <TableCell>
                                    Recipe · {data.recipeSource}
                                </TableCell>
                                <TableCell />
                            </TableRow>
                        ))}
                </Grid>
                {!data.accounts.length &&
                    !Object.keys(data.inheritedRoles).length && (
                        <p>No test accounts configured.</p>
                    )}
            </RuntimeSection>
            {editor && (
                <BindingDialog
                    editor={editor}
                    secrets={data.variables.filter((v) => v.kind === "secret")}
                    owner={owner}
                    busy={isPending}
                    close={() => {
                        setEditor(undefined);
                    }}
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
                        } catch {
                            toast({
                                variant: "danger",
                                title: "Couldn’t save configuration",
                                description:
                                    "Check the fields and reload if the binding has changed.",
                            });
                        }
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
    ) => (
        <label className="grid gap-1 text-sm">
            {label}
            <Input
                name={name}
                defaultValue={value ?? ""}
                type={type}
                required={required}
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
        void save(body);
    };
    return (
        <Dialog
            open
            onOpenChange={(open) => {
                if (!open && !busy) close();
            }}
        >
            <DialogContent className="max-h-[85vh] overflow-auto">
                <DialogTitle>
                    {operation[0].toUpperCase() + operation.slice(1)} {identity}
                </DialogTitle>
                <DialogDescription>
                    {collection === "variables"
                        ? scope === "both" && kind === "plain"
                            ? "App and E2E suite switch together after setup succeeds."
                            : scopeNames[scope] + " · " + applies(scope, kind)
                        : method === "header_token"
                          ? "Agent probes and mapped suite runs use this identity."
                          : "Mapped suite runs use this account. Agent UI login is planned for Phase 2."}
                    {operation === "delete" && editor.inherited
                        ? " Removing this override restores " +
                          editor.inherited +
                          "."
                        : ""}
                </DialogDescription>
                <form className="grid gap-3" onSubmit={submit}>
                    {editing && collection === "variables" && (
                        <>
                            {field("name", "Name", variable?.name, true)}
                            <label>
                                Kind{" "}
                                <select
                                    aria-label="Kind"
                                    value={kind}
                                    disabled={!!row?.id}
                                    onChange={(e) =>
                                        setKind(e.target.value as typeof kind)
                                    }
                                >
                                    <option value="plain">Plain</option>
                                    {owner && (
                                        <option value="secret">Secret</option>
                                    )}
                                </select>
                            </label>
                            <label>
                                Scope{" "}
                                <select
                                    aria-label="Scope"
                                    value={scope}
                                    onChange={(e) =>
                                        setScope(e.target.value as typeof scope)
                                    }
                                >
                                    {Object.entries(scopeNames).map(
                                        ([k, label]) => (
                                            <option key={k} value={k}>
                                                {label}
                                            </option>
                                        ),
                                    )}
                                </select>
                            </label>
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
                            {field("role", "Role", account?.role, true)}
                            <label>
                                Method{" "}
                                <select
                                    aria-label="Method"
                                    value={method}
                                    disabled={!!row?.id}
                                    onChange={(e) =>
                                        setMethod(
                                            e.target.value as typeof method,
                                        )
                                    }
                                >
                                    {Object.entries(methods).map(
                                        ([k, label]) => (
                                            <option key={k} value={k}>
                                                {label}
                                            </option>
                                        ),
                                    )}
                                </select>
                            </label>
                            {method === "email_password" && (
                                <>
                                    {field(
                                        "loginUrl",
                                        "Login URL",
                                        account?.loginUrl,
                                        true,
                                    )}
                                    {field(
                                        "email",
                                        "Email",
                                        account?.email,
                                        true,
                                        "email",
                                    )}
                                    {field(
                                        "emailEnv",
                                        "Suite email variable",
                                        account?.emailEnv,
                                    )}
                                    {field(
                                        "passwordEnv",
                                        "Suite password variable",
                                        account?.passwordEnv,
                                    )}
                                </>
                            )}
                            {method === "header_token" && (
                                <>
                                    {field(
                                        "header",
                                        "Header",
                                        account?.header,
                                        true,
                                    )}
                                    {field(
                                        "service",
                                        "Target service",
                                        account?.service,
                                        true,
                                    )}
                                    {field("scheme", "Scheme", account?.scheme)}
                                    {field(
                                        "tokenEnv",
                                        "Suite token variable",
                                        account?.tokenEnv,
                                    )}
                                </>
                            )}
                            {method !== "login_command" &&
                                secrets.length > 0 && (
                                    <label>
                                        Credential source{" "}
                                        <select
                                            name="variableId"
                                            value={variableId}
                                            onChange={(e) =>
                                                setVariableId(e.target.value)
                                            }
                                        >
                                            <option value="">
                                                Account credential
                                            </option>
                                            {secrets.map((v) => (
                                                <option key={v.id} value={v.id}>
                                                    {v.name}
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
                    <DialogFooter>
                        <Button
                            type="button"
                            size="sm"
                            variant="secondary"
                            onClick={close}
                            disabled={busy}
                        >
                            Cancel
                        </Button>
                        <Button
                            type="submit"
                            size="sm"
                            variant="primary"
                            disabled={busy}
                        >
                            {operation === "delete" ? "Delete" : "Save"}
                        </Button>
                    </DialogFooter>
                </form>
            </DialogContent>
        </Dialog>
    );
}
