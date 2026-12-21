"use client";

import { useState, type ReactNode } from "react";
import { Checkbox } from "@components/ui/checkbox";
import { Input } from "@components/ui/input";
import { RadioGroup } from "@components/ui/radio-group";
import { useGetSelectedRepositories } from "@services/codeManagement/hooks";
import type {
    CloudModule,
    Connection,
    Provider,
} from "@services/security-scans/cloud";

function Choice({
    id,
    label,
    hint,
    control,
}: {
    id: string;
    label: string;
    hint?: string;
    control: ReactNode;
}) {
    return (
        <div className="flex items-start gap-3">
            <span className="pt-0.5">{control}</span>
            <label htmlFor={id} className="cursor-pointer">
                {label}
                {hint && (
                    <span className="text-text-secondary block text-xs">
                        {hint}
                    </span>
                )}
            </label>
        </div>
    );
}

/** What a connection may read; the template grants exactly these. */
export function ModuleFields({
    provider,
    initial = [],
}: {
    provider: Provider;
    initial?: Connection["modules"];
}) {
    return (
        <fieldset className="space-y-3 rounded-lg border px-4 py-3">
            <legend className="px-1 font-medium">What Kodus may read</legend>
            <Choice
                id="module-posture"
                label="Storage settings"
                hint="Whether a bucket is public, encrypted, versioned and logged. Never objects or data."
                control={
                    <Checkbox
                        id="module-posture"
                        size="icon-xs"
                        checked
                        disabled
                    />
                }
            />
            {(
                (provider === "aws"
                    ? [
                          [
                              "threats",
                              "Security alerts",
                              "Signs of an attack and known vulnerabilities AWS already reports in this account: Security Hub findings (GuardDuty, Inspector, Config), or GuardDuty directly.",
                          ],
                          [
                              "governance",
                              "Account access settings",
                              "Who can take over the account: whether the root user has MFA or an access key, the password policy, and which users and groups hold AdministratorAccess directly. Read-only IAM calls (GetAccountSummary, GetAccountPasswordPolicy, ListEntitiesForPolicy on AdministratorAccess only); Kodus never creates a credential report and cannot change users or policies.",
                          ],
                          [
                              "keys",
                              "Leaked keys",
                              "When a scan finds an AWS access key written in your code, Kodus asks this account whether the key is yours, still active, which user owns it and when it was last used. Only the key ID (AKIA…) is sent, never the secret. Kodus never signs in with the key and cannot change keys or users.",
                          ],
                      ]
                    : provider === "gcp"
                      ? [
                            [
                                "governance",
                                "Account access settings",
                                "Who can reach the project: project roles granted to everyone or basic roles (Owner, Editor), service account keys and their age, and firewall rules open to the internet. A custom role with only resourcemanager.projects.getIamPolicy, iam.serviceAccounts.list, iam.serviceAccountKeys.list and compute.firewalls.list: Kodus never reads a key and cannot change roles or rules.",
                            ],
                        ]
                      : []) as [CloudModule, string, string][]
            ).map(([name, label, hint]) => (
                <Choice
                    key={name}
                    id={"module-" + name}
                    label={label}
                    hint={hint}
                    control={
                        <Checkbox
                            id={"module-" + name}
                            name={name}
                            value="on"
                            size="icon-xs"
                            defaultChecked={initial.includes(name)}
                        />
                    }
                />
            ))}
        </fieldset>
    );
}

/** Where the account's infrastructure is declared, so findings point to code. */
export function IacFields({
    teamId,
    initial,
}: {
    teamId: string;
    initial?: Connection["iac"];
}) {
    const [kind, setKind] = useState<"none" | "terraform">(
        initial?.kind ?? "none",
    );
    const chosen =
        initial?.kind === "terraform" ? initial.repositories : undefined;
    const [selected, setSelected] = useState<string[]>(
        chosen?.map((r) => r.id) ?? [],
    );
    const {
        data: repositories = [],
        isLoading,
        isError,
        refetch,
    } = useGetSelectedRepositories(teamId, kind === "terraform");
    return (
        <fieldset className="space-y-3 rounded-lg border px-4 py-3">
            <legend className="px-1 font-medium">
                How is this account managed?
            </legend>
            <RadioGroup.Root
                name="iacKind"
                value={kind}
                onValueChange={(v) => setKind(v as typeof kind)}>
                {(
                    [
                        [
                            "none",
                            "Console or another tool",
                            "Findings point to the resource in AWS; fixes come as console or CLI steps.",
                        ],
                        [
                            "terraform",
                            "Terraform",
                            "Findings point to the Terraform file and line, so you fix them in code and apply through your pipeline.",
                        ],
                    ] as const
                ).map(([value, label, hint]) => (
                    <Choice
                        key={value}
                        id={"iac-" + value}
                        label={label}
                        hint={hint}
                        control={
                            <RadioGroup.Item
                                id={"iac-" + value}
                                value={value}
                                size="icon-xs"
                            />
                        }
                    />
                ))}
            </RadioGroup.Root>
            {kind === "terraform" && (
                <div className="space-y-3 pl-7">
                    {isLoading ? (
                        <p
                            role="status"
                            className="text-text-secondary text-xs">
                            Loading the team’s repositories…
                        </p>
                    ) : isError ? (
                        <p role="alert" className="text-danger text-xs">
                            Could not load the team’s repositories.{" "}
                            <button
                                type="button"
                                className="underline"
                                onClick={() => refetch()}>
                                Try again
                            </button>
                        </p>
                    ) : !repositories.length ? (
                        <p
                            role="status"
                            className="text-text-secondary text-xs">
                            This team has no repositories yet. Add the one with
                            the Terraform in Repositories first.
                        </p>
                    ) : (
                        <fieldset className="space-y-2">
                            <legend className="mb-2">
                                Repositories with the Terraform (up to 5)
                            </legend>
                            <ul className="flex max-h-56 flex-col gap-2 overflow-y-auto">
                                {repositories.map((r, i) => {
                                    const id = "iac-repo-" + r.id;
                                    const on = selected.includes(r.id);
                                    return (
                                        <li key={r.id}>
                                            <Choice
                                                id={id}
                                                label={
                                                    r.organizationName +
                                                    "/" +
                                                    r.name
                                                }
                                                control={
                                                    <Checkbox
                                                        id={id}
                                                        name="iacRepositories"
                                                        value={r.id}
                                                        size="icon-xs"
                                                        checked={on}
                                                        // The browser asks for one when none is picked.
                                                        required={
                                                            !selected.length &&
                                                            i === 0
                                                        }
                                                        disabled={
                                                            !on &&
                                                            selected.length >= 5
                                                        }
                                                        onCheckedChange={(
                                                            next,
                                                        ) =>
                                                            setSelected(
                                                                (ids) =>
                                                                    next ===
                                                                    true
                                                                        ? [
                                                                              ...ids,
                                                                              r.id,
                                                                          ]
                                                                        : ids.filter(
                                                                              (
                                                                                  x,
                                                                              ) =>
                                                                                  x !==
                                                                                  r.id,
                                                                          ),
                                                            )
                                                        }
                                                    />
                                                }
                                            />
                                        </li>
                                    );
                                })}
                            </ul>
                        </fieldset>
                    )}
                    <label className="flex flex-col gap-2">
                        Folder (optional)
                        <Input
                            size="md"
                            name="iacPath"
                            defaultValue={chosen?.[0]?.path}
                            placeholder="Empty reads the whole repository, e.g. infra/prod"
                            pattern="(?!.*\.\.)(?!/)[\w./\-]{0,200}"
                            title="A folder inside the repository, like infra/prod"
                        />
                    </label>
                </div>
            )}
        </fieldset>
    );
}

/** Turns the form's module and source fields into the connection config. */
export function sourceConfig(form: FormData) {
    const repositories = form.getAll("iacRepositories").map(String);
    const path = String(form.get("iacPath") ?? "").trim();
    return {
        modules: {
            posture: true as const,
            ...(form.get("threats") ? { threats: true } : {}),
            ...(form.get("keys") ? { keys: true } : {}),
            ...(form.get("governance") ? { governance: true } : {}),
        },
        iac:
            form.get("iacKind") === "terraform"
                ? {
                      kind: "terraform" as const,
                      repositories: repositories.slice(0, 5).map((id) => ({
                          id,
                          ...(path ? { path } : {}),
                      })),
                  }
                : { kind: "none" as const },
    };
}
