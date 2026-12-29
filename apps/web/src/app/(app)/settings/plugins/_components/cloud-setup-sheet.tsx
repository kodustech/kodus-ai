"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import Link from "next/link";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import {
    Sheet,
    SheetClose,
    SheetContent,
    SheetDescription,
    SheetTitle,
} from "@components/ui/sheet";
import { Skeleton } from "@components/ui/skeleton";
import {
    cloudRequest,
    providers,
    type CloudModule,
    type Connection,
    type Provider,
} from "@services/security-scans/cloud";
import {
    addressNotes,
    isRefusedSignIn,
    signInText,
    type AccountCause,
    type SignInDetail,
} from "@services/security-scans/cloud-sign-in";
import { useQuery } from "@tanstack/react-query";
import {
    ArrowRight,
    Check,
    ChevronRight,
    CircleAlert,
    CircleCheck,
    X,
} from "lucide-react";
import { apiErrorMessage } from "src/core/utils/api-error";

import { moduleNames } from "./cloud-account-check";
import { CloudAuthorization, type Setup } from "./cloud-authorization";
import {
    awsRegions,
    FieldHelp,
    fieldHelp,
    invalidBuckets,
} from "./cloud-field-help";
import { CloudMark } from "./cloud-mark";
import { IacFields, ModuleFields, sourceConfig } from "./cloud-source-fields";

const fields = {
    aws: { region: "Region", accountId: "AWS account ID" },
    gcp: {
        projectId: "Project ID",
        projectNumber: "Project number",
    },
    azure: {
        tenantId: "Tenant ID",

        subscriptionId: "Subscription ID",
        resourceGroup: "Resource group",
    },
};
const uuid = "[0-9a-fA-F]{8}-([0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}";
/** Browser-side checks that match the API, with the message shown when one fails. */
const formats: Record<string, { pattern: string; title: string }> = {
    name: {
        pattern: "[a-zA-Z0-9][a-zA-Z0-9 _\\-]{0,47}",
        title: "Letters, digits, spaces, _ and -, up to 48 characters.",
    },
    accountId: { pattern: "\\d{12}", title: "12 digits." },
    projectNumber: { pattern: "\\d{1,20}", title: "Digits only." },
    projectId: {
        pattern: "[a-z][a-z0-9\\-]{4,28}[a-z0-9]",
        title: "6 to 30 lowercase letters, digits and -.",
    },
    tenantId: { pattern: uuid, title: "A GUID." },
    subscriptionId: { pattern: uuid, title: "A GUID." },
    resourceGroup: {
        pattern: "[\\w\\-][\\w.\\-]{0,89}",
        title: "Letters, digits, ., _ and -.",
    },
};
/** Why the list is optional, in each provider's terms. */
type TestResult = {
    verified: boolean;
    observed: number;
    total: number;
    modules?: Partial<Record<CloudModule, boolean>>;
    /** Requested modules the cloud has not granted yet. */
    waiting?: string[];
    /** Modules whose check got no answer: granted or not is unknown. */
    unanswered?: string[];
    /** Why the sign-in was refused, when it was: a closed cause and detail. */
    cause?: AccountCause;
    detail?: SignInDetail;
    /** What the sign-in used. */
    issuer?: string;
    roleArn?: string;
    /** The issuer the stack was set up for: display only. */
    stackIssuer?: string;
};
/** What the API says was removed: what to delete in the cloud to remove the access. */
type Removed = {
    roleName?: string;
    issuer?: string;
    account?: string;
    verified?: boolean;
};

/** What the access is made of, in the customer's own console. */
export function removalText(removed: Pick<Removed, "roleName" | "issuer">) {
    return removed.roleName && removed.issuer
        ? `To remove the access, delete the CloudFormation stack that created role ${removed.roleName} and the identity provider ${removed.issuer}.`
        : "To remove the access, delete the stack or deployment you created for Kodus in your cloud console.";
}

/** The Test connection line: sign-in result, issuer and role. */
export function testLine(
    test: Pick<
        TestResult,
        "cause" | "detail" | "issuer" | "roleArn" | "stackIssuer"
    >,
) {
    if (!test.cause && !test.issuer && !test.roleArn) return "";
    return [
        test.cause
            ? `Test connection: sign-in failed: ${test.cause}.`
            : "Test connection: sign-in ok.",
        test.issuer && `Issuer ${test.issuer}.`,
        test.roleArn && `Role ${test.roleArn}.`,
        isRefusedSignIn(test.cause) &&
            addressNotes(test.issuer, test.stackIssuer),
    ]
        .filter(Boolean)
        .join(" ");
}
const NOT_FOUND =
    "AWS does not know Kodus yet. Check that the command finished without an error, then test again. It can take a minute to take effect.";
const fullText = (test: TestResult) =>
    test.cause &&
    signInText(
        test.cause,
        undefined,
        undefined,
        test.detail,
        test.issuer,
        test.stackIssuer,
        !!test.stackIssuer,
    );
const label = (modules: string[]) =>
    modules
        .map(
            (m) =>
                moduleNames[m as keyof typeof moduleNames] ??
                m[0].toUpperCase() + m.slice(1),
        )
        .join(", ");
const scopeHint = {
    aws: "Leave empty and Kodus lists the account's buckets and reads their settings, never objects. List names to restrict the role to exactly those buckets, with no listing.",
    gcp: "Leave empty and Deep Scan reads the buckets this repository declares in Terraform: the role may read bucket settings across the project, never objects. List names to grant the role on exactly those buckets.",
    azure: "Leave empty and Deep Scan reads the storage accounts this repository declares in Terraform: the role may read blob service settings across the resource group, never data. List names to assign the role on exactly those accounts.",
};
const storage = {
    aws: "S3 buckets",
    gcp: "Cloud Storage buckets",
    azure: "Blob storage accounts",
};
export type Panel = {
    provider: Provider;
    connection?: Pick<
        Connection,
        | "id"
        | "name"
        | "verified"
        | "modules"
        | "iac"
        | "waiting"
        | "roleName"
        | "issuer"
    >;
};
/** How often the cloud is asked while the person deploys, and for how long. */
const POLL_MS = 8_000;
const GIVE_UP_MS = 15 * 60_000;

export function SetupSheet({
    provider,
    connection,
    teamId,
    close,
    refresh,
}: Panel & {
    teamId: string;
    close: () => void;
    refresh: () => Promise<void>;
}) {
    // Not connected yet, or a change still waiting: show what to do at once.
    const [openedWaiting] = useState(
        () =>
            !!connection &&
            (!connection.verified || (connection.waiting?.length ?? 0) > 0),
    );
    const waitingSetup = useQuery({
        queryKey: ["cloud-setup", teamId, connection?.id],
        queryFn: () =>
            cloudRequest<Setup>(teamId, {
                operation: "setup",
                id: connection?.id,
            }),
        enabled: openedWaiting,
        staleTime: Infinity,
    });
    /** null: cleared on purpose; undefined: nothing chosen yet. */
    const [chosenSetup, setSetup] = useState<Setup | null>();
    const setup =
        chosenSetup === undefined
            ? openedWaiting
                ? waitingSetup.data
                : undefined
            : (chosenSetup ?? undefined);
    const [busy, setBusy] = useState(false);
    const [confirm, setConfirm] = useState(false);
    const [error, setError] = useState("");
    const [test, setTest] = useState<TestResult>();
    const [removed, setRemoved] = useState<Removed>();
    const id = setup?.id ?? connection?.id;
    const [clientId, setClientId] = useState("");
    const [activated, setActivated] = useState(connection?.verified === true);
    const [launch, setLaunch] = useState(false);
    /** Asked the cloud for long enough: the person tests by hand from here. */
    const [gaveUp, setGaveUp] = useState(false);
    const [editing, setEditing] = useState(false);
    const [notice, setNotice] = useState("");
    /** Modules saved on this connected account that the cloud has not granted yet. */
    const [waiting, setWaiting] = useState<string[]>(connection?.waiting ?? []);
    const connected = connection?.verified === true;
    const pending = useRef(false);
    /** Grows with each action: an answer asked for before one no longer counts. */
    const actions = useRef(0);
    const asking = useRef(false);
    const isClientId = (clientId: string) =>
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(clientId);
    const validClient = isClientId(clientId);
    const needsId =
        provider === "azure" &&
        !activated &&
        (!!setup?.provider || connection?.verified === false);
    async function perform(fn: () => Promise<void>) {
        if (pending.current) return;
        pending.current = true;
        actions.current++;
        setBusy(true);
        setError("");
        try {
            await fn();
        } catch (err) {
            setError(
                apiErrorMessage(err) ??
                    "Request failed. Check the provider settings and your repository permissions.",
            );
        } finally {
            pending.current = false;
            setBusy(false);
        }
    }
    const dismiss = () => {
        if (id) refresh();
        close();
    };
    const verify = (candidate = clientId) =>
        perform(async () => {
            if (!id) return;
            setTest(undefined);
            const result = await cloudRequest<TestResult>(teamId, {
                operation: "test",
                id,
                ...(needsId ? { clientId: candidate } : {}),
            });
            await settle(result);
        });
    async function settle(result: TestResult) {
        setTest(result);
        if (result.waiting) {
            setWaiting(result.waiting);
            if (!result.waiting.length) {
                setNotice("Granted. Everything you chose is active now.");
                setSetup(null);
                await refresh();
            }
        }
        if (result.verified) {
            setActivated(true);
            await refresh();
        }
    }
    /** Asks without a word until the cloud says yes: a no only means not yet. */
    const checkQuietly = useEffectEvent(async () => {
        if (!id || pending.current || asking.current || document.hidden) return;
        const asked = actions.current;
        asking.current = true;
        try {
            const result = await cloudRequest<TestResult>(teamId, {
                operation: "test",
                id,
            });
            const done = connected
                ? result.waiting?.length === 0
                : result.verified &&
                  !result.cause &&
                  // Google Cloud takes a minute to apply a grant it already made.
                  (provider !== "gcp" ||
                      Object.values(result.modules ?? {}).every(Boolean));
            if (done && asked === actions.current) await settle(result);
        } catch {
            // The next one asks again; Test connection shows the error.
        } finally {
            asking.current = false;
        }
    });
    const verifyOnReturn = useEffectEvent(() => verify());
    /** Pasting one command: the screen finds out by itself. Otherwise, on the way back. */
    const polls = provider === "aws" || !!setup?.command;
    const awaitingCloud = !activated || waiting.length > 0;
    useEffect(() => {
        if (!launch || needsId || !awaitingCloud || polls) return;
        function returned() {
            setLaunch(false);
            verifyOnReturn();
        }
        window.addEventListener("focus", returned, { once: true });
        return () => window.removeEventListener("focus", returned);
    }, [launch, needsId, awaitingCloud, polls]);
    useEffect(() => {
        if (!launch || !awaitingCloud || !polls) return;
        const ask = () => void checkQuietly();
        const every = setInterval(ask, POLL_MS);
        const stop = setTimeout(() => {
            setLaunch(false);
            setGaveUp(true);
        }, GIVE_UP_MS);
        window.addEventListener("focus", ask);
        return () => {
            clearInterval(every);
            clearTimeout(stop);
            window.removeEventListener("focus", ask);
        };
    }, [launch, awaitingCloud, polls]);

    /** Refused before it ever worked, with no better reason: not created yet. */
    const firstTry = (t: TestResult) =>
        provider === "aws" &&
        !connected &&
        !!t.cause &&
        [undefined, "other", "no-provider-for-issuer"].includes(t.detail);
    const settled = !!removed || (!!id && activated && !waiting.length);

    return (
        <Sheet
            open
            onOpenChange={(open) => {
                if (!open && !busy) dismiss();
            }}>
            <SheetContent
                className={`w-full gap-0 py-0 ${connected ? "sm:max-w-[560px]" : "sm:max-w-[460px]"}`}>
                <header className="flex items-center gap-3 border-b p-5">
                    <CloudMark provider={provider} />
                    <div className="min-w-0 flex-1">
                        <SheetTitle className="break-words">
                            {connection?.name ??
                                "Connect " + providers[provider]}
                        </SheetTitle>
                        <SheetDescription className="mt-1 break-all">
                            Read-only access
                        </SheetDescription>
                    </div>
                    <SheetClose
                        aria-label="Close"
                        disabled={busy}
                        className="text-text-secondary hover:text-text-primary rounded-md p-2">
                        <X size={18} />
                    </SheetClose>
                </header>
                {!connection && (
                    <ol
                        aria-label="Connection progress"
                        className="flex items-center gap-3 border-b px-5 py-3 text-xs">
                        {["Account", "Read access"].map((label, i) => (
                            <li
                                key={label}
                                aria-current={
                                    i === Number(!!id) ? "step" : undefined
                                }
                                className="text-text-secondary aria-current:text-text-primary flex items-center gap-2">
                                <span
                                    className={`grid size-5 place-items-center rounded-full ${i === Number(!!id) ? "bg-primary-light text-primary-dark" : "bg-card-lv3"}`}>
                                    {id && i === 0 ? (
                                        <Check size={13} />
                                    ) : (
                                        i + 1
                                    )}
                                </span>
                                {label}
                                {i === 0 && (
                                    <ChevronRight
                                        size={14}
                                        className="text-text-tertiary"
                                    />
                                )}
                            </li>
                        ))}
                    </ol>
                )}
                <div className="min-h-0 flex-1 space-y-5 overflow-y-auto p-5 text-sm">
                    {removed ? (
                        <section className="space-y-3" role="status">
                            <p>
                                Disconnected. Nothing is deleted in your{" "}
                                {providers[provider]} account.
                            </p>
                            <p>{removalText(removed)}</p>
                            {removed.verified === false && (
                                <p className="text-text-secondary text-xs">
                                    A connection that is not verified is removed
                                    after 24 hours.
                                </p>
                            )}
                        </section>
                    ) : !id ? (
                        <form
                            id="cloud-setup"
                            onSubmit={(event) => {
                                event.preventDefault();
                                if (busy) return;
                                const form = new FormData(event.currentTarget);
                                const {
                                    threats: _threats,
                                    keys: _keys,
                                    governance: _governance,
                                    instances: _instances,
                                    activity: _activity,
                                    network: _network,
                                    access: _access,
                                    iacKind: _iacKind,
                                    iacRepositories: _iacRepositories,
                                    iacPath: _iacPath,
                                    ...fields
                                } = Object.fromEntries(form);
                                const config = {
                                    ...fields,
                                    ...sourceConfig(form),
                                    provider,
                                    buckets: String(form.get("buckets"))
                                        .split(",")
                                        .map((s) => s.trim())
                                        .filter(Boolean),
                                };
                                const bad = invalidBuckets(
                                    provider,
                                    config.buckets,
                                );
                                if (bad) {
                                    setError(bad);
                                    return;
                                }
                                perform(async () => {
                                    const result = await cloudRequest<Setup>(
                                        teamId,
                                        { operation: "prepare", config },
                                    );
                                    setSetup(result);
                                    await refresh();
                                });
                            }}>
                            <fieldset
                                disabled={busy}
                                className="flex flex-col gap-4">
                                {Object.entries({
                                    name: "Environment name",
                                    ...fields[provider],
                                }).map(([key, label]) => (
                                    <div key={key} className="space-y-2">
                                        <label className="flex flex-col gap-2 font-medium">
                                            {label}
                                            {provider === "aws" &&
                                            key === "region" ? (
                                                <select
                                                    name="region"
                                                    required
                                                    defaultValue="us-east-1"
                                                    aria-describedby="help-region"
                                                    className="border-card-lv3 bg-card-lv2 text-text-primary focus-visible:ring-primary h-10 w-full rounded-xl border px-5 text-sm font-normal focus:outline-none focus-visible:ring-2">
                                                    {awsRegions.map((r) => (
                                                        <option
                                                            key={r}
                                                            value={r}>
                                                            {r}
                                                        </option>
                                                    ))}
                                                </select>
                                            ) : (
                                                <Input
                                                    size="md"
                                                    name={key}
                                                    required
                                                    aria-describedby={
                                                        "help-" + key
                                                    }
                                                    inputMode={
                                                        key === "accountId" ||
                                                        key === "projectNumber"
                                                            ? "numeric"
                                                            : undefined
                                                    }
                                                    pattern={
                                                        formats[key]?.pattern
                                                    }
                                                    title={formats[key]?.title}
                                                    maxLength={
                                                        key === "name"
                                                            ? 48
                                                            : 1500
                                                    }
                                                    placeholder={
                                                        key === "projectId"
                                                            ? "my-project"
                                                            : key === "name"
                                                              ? "Production"
                                                              : key ===
                                                                  "accountId"
                                                                ? "123456789012"
                                                                : undefined
                                                    }
                                                />
                                            )}
                                        </label>
                                        <FieldHelp
                                            id={"help-" + key}
                                            help={fieldHelp[provider][key]}
                                        />
                                    </div>
                                ))}
                                <ModuleFields provider={provider} />
                                <IacFields teamId={teamId} />
                                <details className="group rounded-lg border px-4 py-3">
                                    <summary className="cursor-pointer font-medium">
                                        Limit to specific {storage[provider]}{" "}
                                        <span className="text-text-secondary font-normal">
                                            (optional)
                                        </span>
                                    </summary>
                                    <div className="mt-3 space-y-2">
                                        <p className="text-text-secondary text-xs leading-5">
                                            {scopeHint[provider]}
                                        </p>
                                        <label className="flex flex-col gap-2 font-medium">
                                            {storage[provider]}
                                            <Input
                                                size="md"
                                                name="buckets"
                                                aria-describedby="help-buckets"
                                                maxLength={1500}
                                                placeholder={
                                                    provider === "azure"
                                                        ? "appassets, appbackups"
                                                        : "app-assets, app-backups"
                                                }
                                            />
                                        </label>
                                        <p className="text-text-secondary text-xs">
                                            Up to 20 names, separated by commas.
                                        </p>
                                        <FieldHelp
                                            id="help-buckets"
                                            help={fieldHelp[provider].buckets}
                                        />
                                    </div>
                                </details>
                            </fieldset>
                            <div className="text-text-secondary mt-5 space-y-1 text-xs leading-5">
                                <p>
                                    Next, you create a read-only role for Kodus
                                    in your cloud account. Kodus never reads
                                    your files and stores no access keys.
                                </p>
                                <p>
                                    Your AI model receives resource names and
                                    what was read about them.
                                </p>
                            </div>
                        </form>
                    ) : (
                        <>
                            {connected && waiting.length > 0 && (
                                <div
                                    role="status"
                                    className="border-warning/40 space-y-2 rounded-lg border p-3">
                                    <p className="font-medium">
                                        {`${label(waiting)}: waiting for ${providers[provider]}`}
                                    </p>
                                    <p className="text-text-secondary text-xs leading-5">
                                        Saved. Kodus starts reading it once you
                                        update the role below. Everything else
                                        keeps working.
                                    </p>
                                    <button
                                        type="button"
                                        className="text-text-secondary text-xs underline"
                                        disabled={busy}
                                        onClick={() =>
                                            perform(async () => {
                                                await cloudRequest(teamId, {
                                                    operation: "update",
                                                    id,
                                                    config: { discard: true },
                                                });
                                                setWaiting([]);
                                                setSetup(null);
                                                setTest(undefined);
                                                setNotice(
                                                    "Change discarded. Nothing changed in your cloud or Kodus.",
                                                );
                                                await refresh();
                                            })
                                        }>
                                        Discard this change
                                    </button>
                                </div>
                            )}
                            {setup?.consoleUrl &&
                            (connected ? setup.change?.deploy : !activated) ? (
                                <CloudAuthorization
                                    setup={setup}
                                    verified={activated}
                                    deployed={connection?.verified === true}
                                    clientId={clientId}
                                    onClientId={(value) => {
                                        if (busy) return;
                                        setClientId(value);
                                        setTest(undefined);
                                        if (needsId && isClientId(value))
                                            verify(value);
                                    }}
                                    onOpen={() => {
                                        setGaveUp(false);
                                        setLaunch(true);
                                    }}
                                    waiting={
                                        !polls || !awaitingCloud
                                            ? undefined
                                            : launch
                                              ? "checking"
                                              : gaveUp
                                                ? "stopped"
                                                : undefined
                                    }
                                />
                            ) : activated ? null : waitingSetup.isLoading ? (
                                <Skeleton className="h-40 rounded-lg" />
                            ) : (
                                <Button
                                    variant="helper"
                                    disabled={busy}
                                    size="md"
                                    onClick={() =>
                                        perform(async () =>
                                            setSetup(
                                                await cloudRequest<Setup>(
                                                    teamId,
                                                    { operation: "setup", id },
                                                ),
                                            ),
                                        )
                                    }>
                                    View setup instructions
                                </Button>
                            )}
                            {test && (
                                <div
                                    role="status"
                                    className="flex items-start gap-2 rounded-lg border p-3">
                                    {test.verified && !test.cause ? (
                                        <CircleCheck className="text-success mt-0.5 size-4 shrink-0" />
                                    ) : (
                                        <CircleAlert className="text-warning mt-0.5 size-4 shrink-0" />
                                    )}
                                    <div className="flex flex-col gap-2">
                                        <p className="font-medium">
                                            {test.cause
                                                ? firstTry(test)
                                                    ? "Not connected yet."
                                                    : "Sign-in refused."
                                                : test.verified
                                                  ? "Connected."
                                                  : test.observed
                                                    ? "Partial access."
                                                    : "Could not verify access."}{" "}
                                            {test.total
                                                ? `Read ${test.observed} of ${test.total} resources.`
                                                : test.cause
                                                  ? ""
                                                  : test.verified
                                                    ? provider === "aws"
                                                        ? "Scans read every bucket in the account."
                                                        : "Scans read the storage your repository declares in Terraform."
                                                    : "The provider did not accept Kodus's identity yet. Check the deployment finished, then test again."}
                                        </p>
                                        {test.cause && (
                                            <p>
                                                {firstTry(test)
                                                    ? NOT_FOUND
                                                    : fullText(test)}
                                            </p>
                                        )}
                                        {testLine(test) && (
                                            <details
                                                className="text-text-secondary text-xs"
                                                open={
                                                    !!test.cause &&
                                                    !firstTry(test)
                                                }>
                                                <summary className="w-fit cursor-pointer">
                                                    Technical details
                                                </summary>
                                                <p className="pt-1 break-all">
                                                    {firstTry(test) &&
                                                        `${fullText(test)} `}
                                                    {testLine(test)}
                                                </p>
                                            </details>
                                        )}
                                    </div>
                                </div>
                            )}
                            {test?.modules && !test.cause && (
                                <ul
                                    aria-label="What Kodus reads"
                                    className="space-y-1 rounded-lg border p-3">
                                    {(
                                        Object.entries(test.modules) as [
                                            string,
                                            boolean,
                                        ][]
                                    ).map(([module, active]) => (
                                        <li
                                            key={module}
                                            className="flex items-center gap-2">
                                            {active ? (
                                                <CircleCheck className="text-success size-4" />
                                            ) : (
                                                <CircleAlert className="text-warning size-4" />
                                            )}
                                            {label([module])}
                                            <span className="text-text-secondary text-xs">
                                                {active
                                                    ? "active"
                                                    : test.unanswered?.includes(
                                                            module,
                                                        )
                                                      ? "the cloud did not answer: test again in a minute"
                                                      : "not granted yet: check that the deployment finished, then test again"}
                                            </span>
                                        </li>
                                    ))}
                                </ul>
                            )}
                            {connected && !editing && !waiting.length && (
                                <p className="text-text-secondary border-t pt-5 text-xs leading-5">
                                    Each deep scan with Cloud reads this
                                    account. What it finds shows in{" "}
                                    <Link
                                        href="/deep-scan?view=cloud"
                                        className="text-primary-light font-medium hover:underline">
                                        Deep scan, Cloud
                                    </Link>
                                    .
                                </p>
                            )}
                            {connection && (
                                <section className="space-y-3 border-t pt-5">
                                    {editing ? (
                                        <form
                                            id="cloud-edit"
                                            className="space-y-4"
                                            onSubmit={(event) => {
                                                event.preventDefault();
                                                const config = sourceConfig(
                                                    new FormData(
                                                        event.currentTarget,
                                                    ),
                                                );
                                                perform(async () => {
                                                    const result =
                                                        await cloudRequest<Setup>(
                                                            teamId,
                                                            {
                                                                operation:
                                                                    "update",
                                                                id,
                                                                config,
                                                            },
                                                        );
                                                    const change =
                                                        result.change;
                                                    setSetup(
                                                        change?.deploy
                                                            ? result
                                                            : null,
                                                    );
                                                    setWaiting(
                                                        connected
                                                            ? (change?.waiting ??
                                                                  [])
                                                            : [],
                                                    );
                                                    setNotice(
                                                        !change?.deploy
                                                            ? "Saved. The access did not change, so there is nothing to do in your cloud."
                                                            : !connected
                                                              ? "Saved. Follow the updated steps below."
                                                              : change.waiting
                                                                      .length
                                                                ? ""
                                                                : "Saved. Kodus stopped reading " +
                                                                  label(
                                                                      change.removed,
                                                                  ) +
                                                                  ". Update the role below to remove it there too.",
                                                    );
                                                    setTest(undefined);
                                                    setEditing(false);
                                                    await refresh();
                                                });
                                            }}>
                                            <fieldset
                                                disabled={busy}
                                                className="flex flex-col gap-4">
                                                <ModuleFields
                                                    provider={provider}
                                                    initial={[
                                                        ...(connection.modules ??
                                                            []),
                                                        ...(waiting as NonNullable<
                                                            typeof connection.modules
                                                        >),
                                                    ]}
                                                />
                                                <IacFields
                                                    teamId={teamId}
                                                    initial={connection.iac}
                                                />
                                            </fieldset>
                                            <div className="flex gap-4">
                                                <button
                                                    type="button"
                                                    disabled={busy}
                                                    onClick={() =>
                                                        setEditing(false)
                                                    }>
                                                    Cancel
                                                </button>
                                                <Button
                                                    type="submit"
                                                    variant="helper"
                                                    size="sm"
                                                    loading={busy}>
                                                    Save changes
                                                </Button>
                                            </div>
                                        </form>
                                    ) : (
                                        <button
                                            className="text-primary-light font-medium"
                                            disabled={busy}
                                            onClick={() => {
                                                setNotice("");
                                                setEditing(true);
                                            }}>
                                            Change what Kodus reads
                                        </button>
                                    )}
                                    {notice && (
                                        <p
                                            role="status"
                                            className="text-text-secondary text-xs leading-5">
                                            {notice}
                                        </p>
                                    )}
                                </section>
                            )}
                            {connection && (
                                <section className="space-y-3 border-t pt-5">
                                    {confirm ? (
                                        <>
                                            <p>
                                                Disconnect {connection.name}?
                                                Remove the connection from
                                                Kodus. Nothing is deleted in
                                                your {providers[provider]}{" "}
                                                account. Schedules using it will
                                                need a new connection.
                                            </p>
                                            <p className="text-text-secondary text-xs">
                                                {removalText(connection)}
                                            </p>
                                            <div className="flex gap-4">
                                                <button
                                                    disabled={busy}
                                                    onClick={() =>
                                                        setConfirm(false)
                                                    }>
                                                    Cancel
                                                </button>
                                                <button
                                                    className="text-danger"
                                                    disabled={busy}
                                                    onClick={() =>
                                                        perform(async () => {
                                                            const result =
                                                                await cloudRequest<Removed>(
                                                                    teamId,
                                                                    {
                                                                        operation:
                                                                            "disconnect",
                                                                        id,
                                                                    },
                                                                );
                                                            // Stay open: the customer needs the names to delete the right stack.
                                                            setRemoved(result);
                                                            await refresh();
                                                        })
                                                    }>
                                                    Confirm disconnect
                                                </button>
                                            </div>
                                        </>
                                    ) : (
                                        <button
                                            className="text-danger"
                                            onClick={() => setConfirm(true)}>
                                            Disconnect environment
                                        </button>
                                    )}
                                </section>
                            )}
                        </>
                    )}
                    {error && (
                        <p role="alert" className="text-danger">
                            {error}
                        </p>
                    )}
                </div>
                <footer className="bg-card-lv1 flex justify-end gap-2 border-t p-4">
                    <Button
                        variant={settled ? "primary" : "cancel"}
                        size="md"
                        className={settled ? "order-last" : undefined}
                        disabled={busy}
                        onClick={dismiss}>
                        {removed || (id && activated)
                            ? "Done"
                            : id
                              ? "Close"
                              : "Cancel"}
                    </Button>
                    {removed ? null : id ? (
                        <Button
                            variant={settled || polls ? "helper" : "primary"}
                            size="md"
                            loading={busy}
                            disabled={(needsId && !validClient) || busy}
                            onClick={() => verify()}>
                            {test ? "Test again" : "Test connection"}
                        </Button>
                    ) : (
                        <Button
                            form="cloud-setup"
                            type="submit"
                            variant="primary"
                            size="md"
                            disabled={busy}
                            rightIcon={<ArrowRight />}>
                            Continue
                        </Button>
                    )}
                </footer>
            </SheetContent>
        </Sheet>
    );
}
