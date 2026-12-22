"use client";

import { useEffect, useId, type ReactNode } from "react";
import { Checkbox } from "@components/ui/checkbox";
import { Link } from "@components/ui/link";
import { Skeleton } from "@components/ui/skeleton";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    providers,
    useCloudConnections,
    type Connection,
} from "@services/security-scans/cloud";
import type { usePackageCheckChoice } from "@services/security-scans/package-check";
import { analysisNames, type Analysis } from "@services/security-scans/types";

import {
    cloudSelection,
    type useAnalysisSelection,
} from "./application-context";

type Choice = ReturnType<typeof useAnalysisSelection>;

/** Accounts one scan reads at most, as the API holds it. */
const MAX_ACCOUNTS = 3;

const DESCRIPTIONS: Record<Analysis, string> = {
    code: "Vulnerabilities in your source code",
    supply: "The packages your code uses, and their versions",
    infrastructure: "Terraform, Docker, Kubernetes, Helm",
    cloud: "Your cloud accounts: buckets, access and alerts",
};

/**
 * What a scan or a schedule runs on. Cloud alone reads the accounts and never
 * a repository, so who manages the connections is not asked for one. Anyone
 * else scans the cloud from a repository they may scan.
 */
export function useScanTarget(choice: Choice) {
    const managesCloud = usePermission(
        Action.Manage,
        ResourceType.PluginSettings,
    );
    const cloudOnly = choice.cloud && choice.analyses.length === 1;
    return { needsRepository: !(cloudOnly && managesCloud), cloudOnly };
}

const Row = ({
    label,
    description,
    checked,
    disabled,
    onChange,
    children,
}: {
    label: string;
    description?: string;
    checked: boolean;
    disabled?: boolean;
    onChange: (checked: boolean) => void;
    /** What only matters once this is checked. */
    children?: ReactNode;
}) => {
    const id = useId();
    return (
        <li className="flex flex-wrap items-start gap-3 py-2.5">
            <Checkbox
                id={id}
                size="icon-xs"
                className="mt-0.5 size-5 rounded-md"
                aria-label={label}
                aria-describedby={description && `${id}-text`}
                checked={checked}
                disabled={disabled}
                onCheckedChange={(on) => onChange(on === true)}
            />
            <label htmlFor={id} className="min-w-0 flex-1 cursor-pointer">
                <span className="block text-sm font-medium">{label}</span>
                {description && (
                    <span
                        id={`${id}-text`}
                        className="text-text-secondary block text-xs">
                        {description}
                    </span>
                )}
            </label>
            {checked && children && (
                <div className="basis-full pl-8">{children}</div>
            )}
        </li>
    );
};

/** "What should Kodus check?": the four areas, one row each. */
export const WhatToCheck = ({
    choice,
    disabled,
    packageCheck,
}: {
    choice: Choice;
    disabled: boolean;
    /** The option of Dependencies: see PackageCheckOption. */
    packageCheck?: ReactNode;
}) => {
    const { analyses, setAnalyses } = choice;
    return (
        <fieldset disabled={disabled}>
            <legend className="mb-1 text-sm font-semibold">
                What should Kodus check?
            </legend>
            <ul className="divide-card-lv3/60 divide-y">
                {(Object.keys(analysisNames) as Analysis[]).map((id) => (
                    <Row
                        key={id}
                        label={analysisNames[id]}
                        description={DESCRIPTIONS[id]}
                        checked={analyses.includes(id)}
                        disabled={disabled}
                        onChange={(on) =>
                            setAnalyses(
                                on
                                    ? [...analyses, id]
                                    : analyses.filter((a) => a !== id),
                            )
                        }>
                        {id === "supply" && packageCheck}
                    </Row>
                ))}
            </ul>
        </fieldset>
    );
};

/**
 * Under Dependencies: whether the package list is compared with known
 * vulnerabilities. Off until someone turns it on, because it sends the names
 * out; the choice is saved with the repository when the form is sent.
 */
export const PackageCheckOption = ({
    choice,
    repositoryId,
    disabled,
}: {
    choice: ReturnType<typeof usePackageCheckChoice>;
    repositoryId?: string;
    disabled: boolean;
}) => {
    const id = useId();
    const { checked, ready, isError, stopsAlerts } = choice;
    return (
        <div className="flex items-start gap-3">
            <Checkbox
                id={id}
                size="icon-xs"
                className="mt-0.5 size-5 rounded-md"
                aria-describedby={`${id}-text`}
                checked={checked}
                disabled={disabled || !repositoryId || !ready}
                onCheckedChange={(on) => choice.setChecked(on === true)}
            />
            <div className="min-w-0 flex-1">
                <label
                    htmlFor={id}
                    className="block cursor-pointer text-sm font-medium">
                    Check for known vulnerabilities
                </label>
                <p id={`${id}-text`} className="text-text-secondary text-xs">
                    {!repositoryId
                        ? "Choose a repository to turn this on."
                        : isError
                          ? "We couldn’t load this setting, so the scan uses the one saved for this repository."
                          : checked
                            ? "Sends package names and versions, private npm names included, to OSV.dev, a public database. Saved for this repository."
                            : "Without it, the scan only lists the packages. It sends their names and versions, private npm names included, to OSV.dev, a public database."}
                </p>
                {stopsAlerts && (
                    <p role="note" className="text-warning text-xs">
                        This also turns off the vulnerability alerts of this
                        repository.
                    </p>
                )}
            </div>
        </div>
    );
};

const accountName = (c: Connection) => `${providers[c.provider]} · ${c.name}`;

/** Reads only the buckets it names, and it names none. */
const readsNothing = (c: Connection) =>
    c.provider !== "aws" && !c.count && !c.modules?.includes("governance");

/** "In which account?": the team's connected accounts, one chosen when it is the only one. */
export const WhichAccount = ({
    teamId,
    repositoryId,
    choice,
    cloudOnly,
    disabled,
}: {
    teamId?: string;
    /** Lists them as who may scan this repository; none, as who sees plugins. */
    repositoryId?: string;
    choice: Choice;
    cloudOnly: boolean;
    disabled: boolean;
}) => {
    const { environment: value, setEnvironment } = choice;
    const {
        data: connections,
        isLoading,
        isError,
    } = useCloudConnections(teamId, repositoryId);
    const accounts = (connections ?? []).filter((c) => c.verified !== false);
    const only = accounts.length === 1 ? accounts[0].id : undefined;
    useEffect(() => {
        if (only && !value) setEnvironment(only);
    }, [only, value, setEnvironment]);

    const selected = cloudSelection(value);
    const gone =
        !!connections &&
        !!value &&
        (!selected.length ||
            selected.some((id) => !accounts.some((c) => c.id === id)));
    const empty = accounts.filter(
        (c) => cloudOnly && selected.includes(c.id) && readsNothing(c),
    );
    return (
        <fieldset disabled={disabled}>
            <legend className="mb-1 text-sm font-semibold">
                In which account?
            </legend>
            {isLoading ? (
                <Skeleton
                    className="h-10 rounded-xl"
                    aria-label="Loading accounts"
                />
            ) : isError ? (
                <p role="alert" className="text-danger text-sm">
                    We couldn’t load your cloud accounts. Close this and try
                    again.
                </p>
            ) : !accounts.length ? (
                <p className="text-text-secondary text-sm">
                    {connections?.length
                        ? "Your cloud account is not connected yet. "
                        : "No cloud account connected. "}
                    <Link target="_blank" href="/settings/plugins#cloud">
                        {connections?.length
                            ? "Finish connecting it"
                            : "Connect one"}
                    </Link>
                </p>
            ) : accounts.length === 1 && !gone ? (
                <p className="bg-card-lv2 rounded-xl px-3 py-2.5 text-sm">
                    {accountName(accounts[0])}
                </p>
            ) : (
                <ul className="divide-card-lv3/60 divide-y">
                    {accounts.map((c) => (
                        <Row
                            key={c.id}
                            label={accountName(c)}
                            checked={selected.includes(c.id)}
                            disabled={
                                disabled ||
                                (selected.length >= MAX_ACCOUNTS &&
                                    !selected.includes(c.id))
                            }
                            onChange={(on) =>
                                setEnvironment(
                                    (on
                                        ? [...selected, c.id]
                                        : selected.filter((id) => id !== c.id)
                                    ).join(","),
                                )
                            }
                        />
                    ))}
                </ul>
            )}
            {accounts.length > MAX_ACCOUNTS && (
                <p className="text-text-secondary text-xs">
                    Up to {MAX_ACCOUNTS} accounts per scan.
                </p>
            )}
            {gone && (
                <button
                    type="button"
                    className="text-warning mt-1 text-xs underline"
                    onClick={() => setEnvironment("")}>
                    {selected.length
                        ? "An account chosen before is no longer connected"
                        : "Saved environment"}{" "}
                    · Clear
                </button>
            )}
            {empty.map((c) => (
                <p key={c.id} role="note" className="text-warning mt-1 text-xs">
                    {c.name} lists no buckets, so there is nothing to read.{" "}
                    <Link target="_blank" href="/settings/plugins#cloud">
                        Add them to the connection
                    </Link>
                    , or also check Infrastructure on the repository that
                    declares them.
                </p>
            ))}
        </fieldset>
    );
};
