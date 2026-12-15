"use client";

import { useEffect, useEffectEvent, useRef, useState } from "react";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import {
    Sheet,
    SheetClose,
    SheetContent,
    SheetDescription,
    SheetTitle,
} from "@components/ui/sheet";
import {
    cloudRequest,
    providers,
    type Provider,
} from "@services/security-scans/cloud";
import {
    ArrowRight,
    Check,
    ChevronRight,
    CircleAlert,
    CircleCheck,
    Copy,
    X,
} from "lucide-react";

import {
    RepositoryCombobox,
    type RepositoryOption as Repo,
} from "../../../deep-scan/_components/repository-combobox";
import { CloudAuthorization, type Setup } from "./cloud-authorization";
import { CloudMark } from "./cloud-mark";

const fields = {
    aws: { region: "Region", accountId: "AWS account ID" },
    gcp: {
        projectNumber: "Storage project number",
        projectId: "Project ID",
    },
    azure: {
        tenantId: "Tenant ID",

        subscriptionId: "Subscription ID",
        resourceGroup: "Resource group",
    },
};
const storage = {
    aws: "S3 buckets",
    gcp: "Cloud Storage buckets",
    azure: "Blob storage accounts",
};
export type Panel = {
    provider: Provider;
    connection?: { id: string; name: string; verified?: boolean };
};
export function SetupSheet({
    provider,
    connection,
    teamId,
    repo,
    options,
    close,
    refresh,
}: Panel & {
    teamId: string;
    repo?: Repo;
    options: Repo[];
    close: () => void;
    refresh: (id: string) => Promise<void>;
}) {
    const [repositoryId, pick] = useState(repo?.id ?? "");
    const [setup, setSetup] = useState<Setup>();
    const [busy, setBusy] = useState(false);
    const [confirm, setConfirm] = useState(false);
    const [error, setError] = useState("");
    const [copied, setCopied] = useState(false);
    const [test, setTest] = useState<{ observed: number; total: number }>();
    const id = setup?.id ?? connection?.id;
    const [clientId, setClientId] = useState("");
    const [activated, setActivated] = useState(connection?.verified === true);
    const [launch, setLaunch] = useState(false);
    const pending = useRef(false);
    const isClientId = (clientId: string) =>
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(clientId);
    const validClient = isClientId(clientId);
    const needsId =
        provider === "azure" &&
        !activated &&
        (!!setup?.provider || connection?.verified === false);
    const value = setup?.externalId ?? "/var/run/kodus/cloud/" + id + ".jwt";
    async function perform(fn: () => Promise<void>) {
        if (pending.current) return;
        pending.current = true;
        setBusy(true);
        setError("");
        try {
            await fn();
        } catch {
            setError(
                "Request failed. Check the provider settings and your repository permissions.",
            );
        } finally {
            pending.current = false;
            setBusy(false);
        }
    }
    const dismiss = () => {
        if (id && !repo) refresh(repositoryId);
        close();
    };
    const verify = (candidate = clientId) =>
        perform(async () => {
            if (!id) return;
            setTest(undefined);
            const result = await cloudRequest<{
                observed: number;
                total: number;
            }>(teamId, repositoryId, {
                operation: "test",
                id,
                ...(needsId ? { clientId: candidate } : {}),
            });
            setTest(result);
            if (result.total > 0 && result.observed === result.total) {
                setActivated(true);
                if (repo) await refresh(repositoryId);
            }
        });
    const verifyOnReturn = useEffectEvent(() => verify());
    useEffect(() => {
        if (!launch || needsId || activated) return;
        function returned() {
            setLaunch(false);
            verifyOnReturn();
        }
        window.addEventListener("focus", returned, { once: true });
        return () => window.removeEventListener("focus", returned);
    }, [launch, needsId, activated]);

    return (
        <Sheet
            open
            onOpenChange={(open) => {
                if (!open && !busy) dismiss();
            }}>
            <SheetContent className="w-full gap-0 py-0 sm:max-w-[460px]">
                <header className="flex items-center gap-3 border-b p-5">
                    <CloudMark provider={provider} />
                    <div className="min-w-0 flex-1">
                        <SheetTitle className="break-words">
                            {connection?.name ??
                                (id
                                    ? "Finish setup"
                                    : "Connect " + providers[provider])}
                        </SheetTitle>
                        <SheetDescription className="mt-1 break-all">
                            {options.find((o) => o.id === repositoryId)
                                ?.fullName ?? storage[provider]}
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
                        {["Environment", "Verify access"].map((label, i) => (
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
                    {!id ? (
                        <form
                            id="cloud-setup"
                            onSubmit={(event) => {
                                event.preventDefault();
                                if (!repositoryId || busy) return;
                                const form = new FormData(event.currentTarget);
                                const config = {
                                    ...Object.fromEntries(form),
                                    provider,
                                    buckets: String(form.get("buckets"))
                                        .split(",")
                                        .map((s) => s.trim()),
                                };
                                perform(async () => {
                                    const result = await cloudRequest<Setup>(
                                        teamId,
                                        repositoryId,
                                        { operation: "prepare", config },
                                    );
                                    setSetup(result);
                                    if (repo) await refresh(repositoryId);
                                });
                            }}>
                            <fieldset
                                disabled={busy}
                                className="flex flex-col gap-4">
                                {!repo && (
                                    <RepositoryCombobox
                                        options={options}
                                        value={repositoryId}
                                        onChange={pick}
                                        placeholder="Choose repository"
                                        className="w-full"
                                    />
                                )}
                                {Object.entries({
                                    name: "Environment name",
                                    ...fields[provider],
                                    buckets: storage[provider],
                                }).map(([key, label]) => (
                                    <label
                                        key={key}
                                        className="flex flex-col gap-2 font-medium">
                                        {label}
                                        <Input
                                            size="md"
                                            name={key}
                                            required
                                            maxLength={
                                                key === "name" ? 48 : 1500
                                            }
                                            placeholder={
                                                key === "projectId"
                                                    ? "my-project"
                                                    : key === "name"
                                                      ? "Production"
                                                      : key === "region"
                                                        ? "us-east-1"
                                                        : key === "accountId"
                                                          ? "123456789012"
                                                          : key === "buckets"
                                                            ? provider ===
                                                              "azure"
                                                                ? "appassets, appbackups"
                                                                : "app-assets, app-backups"
                                                            : undefined
                                            }
                                        />
                                        {key === "buckets" && (
                                            <span className="text-text-secondary text-xs font-normal">
                                                Up to 20 names, separated by
                                                commas.
                                            </span>
                                        )}
                                    </label>
                                ))}
                            </fieldset>
                            <p className="text-text-secondary mt-5 text-xs leading-5">
                                Next, authorize access in the provider console.
                                No access keys are required. Your AI model
                                receives sample resource names and versioning
                                states.
                            </p>
                        </form>
                    ) : (
                        <>
                            {setup?.consoleUrl ? (
                                <CloudAuthorization
                                    setup={setup}
                                    verified={activated}
                                    clientId={clientId}
                                    onClientId={(value) => {
                                        if (busy) return;
                                        setClientId(value);
                                        setTest(undefined);
                                        if (needsId && isClientId(value))
                                            verify(value);
                                    }}
                                    onOpen={() => setLaunch(true)}
                                />
                            ) : setup ? (
                                <section className="space-y-3">
                                    <h3 className="font-medium">
                                        {setup.externalId
                                            ? "Update your IAM trust policy"
                                            : "Configure workload identity"}
                                    </h3>
                                    <p className="text-text-secondary leading-6">
                                        {setup.externalId
                                            ? "Require this external ID when Kodus assumes the role. Then test read access to the selected buckets."
                                            : "Ask your administrator to mount a rotating OIDC token at this path on the API and worker."}
                                    </p>
                                    <div className="bg-card-lv2 flex items-center gap-2 rounded-lg p-3">
                                        <code className="flex-1 font-mono text-xs break-all">
                                            {value}
                                        </code>
                                        <button
                                            aria-label="Copy setup value"
                                            className="p-2"
                                            onClick={async () => {
                                                try {
                                                    await navigator.clipboard.writeText(
                                                        value,
                                                    );
                                                    setCopied(true);
                                                } catch {
                                                    setError(
                                                        "Select and copy the value manually.",
                                                    );
                                                }
                                            }}>
                                            {copied ? (
                                                <Check size={16} />
                                            ) : (
                                                <Copy size={16} />
                                            )}
                                        </button>
                                    </div>
                                </section>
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
                                                    repositoryId,
                                                    { operation: "setup", id },
                                                ),
                                            ),
                                        )
                                    }>
                                    View setup instructions
                                </Button>
                            )}
                            {test && (
                                <p
                                    role="status"
                                    className="flex items-center gap-2 rounded-lg border p-3">
                                    {test.observed === test.total ? (
                                        <CircleCheck className="text-success size-4" />
                                    ) : (
                                        <CircleAlert className="text-warning size-4" />
                                    )}
                                    {test.observed === test.total
                                        ? "Access verified."
                                        : test.observed
                                          ? "Partial access."
                                          : "Could not verify access."}{" "}
                                    Read {test.observed} of {test.total}{" "}
                                    resources.
                                </p>
                            )}
                            {connection && (
                                <section className="space-y-3 border-t pt-5">
                                    {confirm ? (
                                        <>
                                            <p>
                                                Disconnect {connection.name}?
                                                Remove its permissions in the
                                                cloud console too. Schedules
                                                using it will need a new
                                                connection.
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
                                                            await cloudRequest(
                                                                teamId,
                                                                repositoryId,
                                                                {
                                                                    operation:
                                                                        "disconnect",
                                                                    id,
                                                                },
                                                            );
                                                            await refresh(
                                                                repositoryId,
                                                            );
                                                            close();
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
                        variant="cancel"
                        size="md"
                        disabled={busy}
                        onClick={dismiss}>
                        {id ? (activated ? "Done" : "Close") : "Cancel"}
                    </Button>
                    {id ? (
                        <Button
                            variant="primary"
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
                            disabled={!repositoryId || busy}
                            rightIcon={<ArrowRight />}>
                            Continue
                        </Button>
                    )}
                </footer>
            </SheetContent>
        </Sheet>
    );
}
