"use client";

import { useState } from "react";
import { useGetSelectedRepositories } from "@services/codeManagement/hooks";
import type { Connection, Provider } from "@services/security-scans/cloud";

/** What a connection may read; the template grants exactly these. */
export function ModuleFields({
    provider,
    initial = [],
}: {
    provider: Provider;
    initial?: Connection["modules"];
}) {
    return (
        <fieldset className="space-y-2 rounded-lg border px-4 py-3">
            <legend className="px-1 font-medium">What Kodus may read</legend>
            <label className="flex items-start gap-2">
                <input type="checkbox" checked disabled className="mt-1" />
                <span>
                    Posture
                    <span className="text-text-secondary block text-xs">
                        Storage settings: versioning, public access, encryption,
                        logging. Never objects or data.
                    </span>
                </span>
            </label>
            {provider === "aws" && (
                <>
                    <label className="flex items-start gap-2">
                        <input
                            type="checkbox"
                            name="threats"
                            defaultChecked={initial.includes("threats")}
                            className="mt-1"
                        />
                        <span>
                            Threats
                            <span className="text-text-secondary block text-xs">
                                Security Hub findings (GuardDuty, Inspector,
                                Config), or GuardDuty directly.
                            </span>
                        </span>
                    </label>
                    <label className="flex items-start gap-2">
                        <input
                            type="checkbox"
                            name="cost"
                            defaultChecked={initial.includes("cost")}
                            className="mt-1"
                        />
                        <span>
                            Cost
                            <span className="text-text-secondary block text-xs">
                                Cost anomalies and cost per service. AWS charges
                                your account US$0.01 per Cost Explorer request;
                                Kodus reads at most once a day.
                            </span>
                        </span>
                    </label>
                </>
            )}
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
    const {
        data: repositories = [],
        isLoading,
        isError,
        refetch,
    } = useGetSelectedRepositories(teamId, kind === "terraform");
    return (
        <fieldset className="space-y-2 rounded-lg border px-4 py-3">
            <legend className="px-1 font-medium">
                How is this account managed?
            </legend>
            {(
                [
                    [
                        "none",
                        "Console or another tool",
                        "Findings come without a code location; fixes come as CLI steps.",
                    ],
                    [
                        "terraform",
                        "Terraform",
                        "Findings point to the file and line, and fixes come as pull requests.",
                    ],
                ] as const
            ).map(([value, label, hint]) => (
                <label key={value} className="flex items-start gap-2">
                    <input
                        type="radio"
                        name="iacKind"
                        value={value}
                        checked={kind === value}
                        onChange={() => setKind(value)}
                        className="mt-1"
                    />
                    <span>
                        {label}
                        <span className="text-text-secondary block text-xs">
                            {hint}
                        </span>
                    </span>
                </label>
            ))}
            {kind === "terraform" && (
                <div className="space-y-2 pl-6">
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
                    ) : (
                        !repositories.length && (
                            <p
                                role="status"
                                className="text-text-secondary text-xs">
                                This team has no repositories yet. Add the one
                                with the Terraform in Repositories first.
                            </p>
                        )
                    )}
                    <label className="flex flex-col gap-1">
                        Repositories with the Terraform (up to 5)
                        <select
                            name="iacRepositories"
                            multiple
                            required
                            defaultValue={chosen?.map((r) => r.id)}
                            size={Math.min(6, Math.max(3, repositories.length))}
                            className="bg-card-lv2 rounded-lg border p-2">
                            {repositories.map((r) => (
                                <option key={r.id} value={r.id}>
                                    {r.organizationName}/{r.name}
                                </option>
                            ))}
                        </select>
                    </label>
                    <label className="flex flex-col gap-1">
                        Folder (optional)
                        <input
                            name="iacPath"
                            defaultValue={chosen?.[0]?.path}
                            placeholder="infra/prod"
                            pattern="(?!.*\.\.)(?!/)[\w./\-]{0,200}"
                            title="A folder inside the repository, like infra/prod"
                            className="bg-card-lv2 rounded-lg border p-2"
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
            ...(form.get("cost") ? { cost: true } : {}),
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
