"use client";

import { useState } from "react";
import { Button } from "@components/ui/button";
import { Card } from "@components/ui/card";
import { Input } from "@components/ui/input";
import { useGetSelectedRepositories } from "@services/codeManagement/hooks";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    cloudRequest,
    providers,
    useCloudConnections,
    type Provider,
} from "@services/security-scans/cloud";
import { Cloud, Database, HardDrive } from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";

type Setup = { id: string; externalId?: string };
function instructions(result: Setup) {
    return result.externalId
        ? "Require this External ID in the role trust policy, then test the connection. " +
              result.externalId
        : "Mount a rotating identity assertion on the API and worker, then test the connection. /var/run/kodus/cloud/" +
              result.id +
              ".jwt";
}
const fields = {
    aws: { region: "Region", roleArn: "IAM role ARN" },
    gcp: {
        projectNumber: "Storage project number",
        audience:
            "Workload identity provider audience (//iam.googleapis.com/…)",
    },
    azure: {
        tenantId: "Tenant ID",
        clientId: "Application client ID",
        subscriptionId: "Subscription ID",
        resourceGroup: "Resource group",
    },
};
const storage = {
    aws: "S3 buckets",
    gcp: "Cloud Storage buckets",
    azure: "Blob storage accounts",
};
const icons = { aws: HardDrive, gcp: Cloud, azure: Database };

export function CloudPlugins() {
    const { teamId } = useSelectedTeamId();
    const { data: repos } = useGetSelectedRepositories(teamId);
    const [repo, setRepo] = useState("");
    const manage = usePermission(Action.Update, ResourceType.PluginSettings);
    return (
        <Card id="cloud" className="space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="font-semibold">Cloud providers</h2>
                    <p className="text-text-secondary text-sm">
                        Read storage versioning for a repository in Deep Scan.
                    </p>
                </div>
                <select
                    aria-label="Cloud repository"
                    className="bg-card-lv2 max-w-full rounded-lg border p-2 text-sm"
                    value={repo}
                    onChange={(e) => setRepo(e.target.value)}>
                    <option value="">Choose a repository</option>
                    {repos?.map((r) => (
                        <option key={r.id} value={String(r.id)}>
                            {r.organizationName}/{r.name}
                        </option>
                    ))}
                </select>
            </div>
            <Connections
                key={teamId + repo}
                teamId={teamId}
                repo={repo}
                manage={manage}
            />
        </Card>
    );
}

function Connections({
    teamId,
    repo,
    manage,
}: {
    teamId: string;
    repo: string;
    manage: boolean;
}) {
    const {
        data = [],
        refetch,
        isError,
        isLoading,
    } = useCloudConnections(teamId, repo);
    const [provider, setProvider] = useState<Provider>();
    const [busy, setBusy] = useState(false);
    const [message, setMessage] = useState("");
    async function run(fn: () => Promise<string>) {
        setBusy(true);
        setMessage("");
        try {
            setMessage(await fn());
            await refetch();
        } catch {
            setMessage(
                "Could not complete the request. Check your permissions and provider settings.",
            );
        } finally {
            setBusy(false);
        }
    }
    return (
        <>
            <div className="grid gap-3 lg:grid-cols-3">
                {(Object.keys(providers) as Provider[]).map((p) => {
                    const Icon = icons[p];
                    return (
                        <div
                            key={p}
                            className="bg-card-lv2 flex flex-col gap-3 rounded-xl border p-4">
                            <Icon size={20} aria-hidden />
                            <div>
                                <h3 className="font-medium">{providers[p]}</h3>
                                <p className="text-text-secondary text-xs">
                                    {storage[p]}
                                </p>
                            </div>
                            {data
                                .filter((c) => c.provider === p)
                                .map((c) => (
                                    <div
                                        key={c.id}
                                        className="border-t pt-2 text-sm">
                                        <p className="break-words">
                                            {c.name} · {c.count} resources
                                        </p>
                                        {manage && (
                                            <div className="flex flex-wrap gap-3">
                                                <button
                                                    disabled={busy}
                                                    onClick={() =>
                                                        run(async () =>
                                                            instructions(
                                                                await cloudRequest<Setup>(
                                                                    teamId,
                                                                    repo,
                                                                    {
                                                                        operation:
                                                                            "setup",
                                                                        id: c.id,
                                                                    },
                                                                ),
                                                            ),
                                                        )
                                                    }>
                                                    Setup
                                                </button>
                                                <button
                                                    className="text-primary-light"
                                                    disabled={busy}
                                                    onClick={() =>
                                                        run(async () => {
                                                            const result =
                                                                await cloudRequest<{
                                                                    observed: number;
                                                                    total: number;
                                                                }>(
                                                                    teamId,
                                                                    repo,
                                                                    {
                                                                        operation:
                                                                            "test",
                                                                        id: c.id,
                                                                    },
                                                                );
                                                            return (
                                                                c.name +
                                                                " · Read versioning for " +
                                                                result.observed +
                                                                " of " +
                                                                result.total +
                                                                " resources."
                                                            );
                                                        })
                                                    }>
                                                    Test connection
                                                </button>
                                                <button
                                                    className="text-danger"
                                                    disabled={busy}
                                                    onClick={() => {
                                                        if (
                                                            window.confirm(
                                                                "Disconnect " +
                                                                    c.name +
                                                                    "? Update any schedules that use this connection.",
                                                            )
                                                        )
                                                            run(async () => {
                                                                await cloudRequest(
                                                                    teamId,
                                                                    repo,
                                                                    {
                                                                        operation:
                                                                            "disconnect",
                                                                        id: c.id,
                                                                    },
                                                                );
                                                                return (
                                                                    "Disconnected " +
                                                                    c.name
                                                                );
                                                            });
                                                    }}>
                                                    Disconnect
                                                </button>
                                            </div>
                                        )}
                                    </div>
                                ))}
                            {manage && (
                                <Button
                                    className="mt-auto"
                                    variant="tertiary"
                                    size="sm"
                                    disabled={
                                        !repo || busy || isLoading || isError
                                    }
                                    onClick={() => {
                                        setProvider(
                                            provider === p ? undefined : p,
                                        );
                                        setMessage("");
                                    }}>
                                    {provider === p
                                        ? "Cancel"
                                        : "Add environment"}
                                </Button>
                            )}
                        </div>
                    );
                })}
            </div>
            {isLoading && <p>Loading cloud connections…</p>}
            {isError && (
                <p role="alert">
                    Could not load cloud connections. Check repository access
                    and Deep Scan availability.
                </p>
            )}
            {message && (
                <p
                    role="status"
                    className="bg-card-lv3 rounded-lg p-3 text-sm break-all">
                    {message}
                </p>
            )}
            {provider && manage && (
                <form
                    key={provider}
                    className="space-y-3 text-sm"
                    onSubmit={(e) => {
                        e.preventDefault();
                        const form = new FormData(e.currentTarget);
                        const config = {
                            ...Object.fromEntries(form),
                            provider,
                            buckets: String(form.get("buckets"))
                                .split(",")
                                .map((s) => s.trim()),
                        };
                        run(async () => {
                            const result = await cloudRequest<{
                                id: string;
                                externalId?: string;
                            }>(teamId, repo, { operation: "connect", config });
                            setProvider(undefined);
                            return "Saved. " + instructions(result);
                        });
                    }}>
                    <h3 className="font-medium">
                        {providers[provider]} environment
                    </h3>
                    <p className="text-text-secondary">
                        {provider === "aws"
                            ? "Allow the Kodus worker and API to assume the role with the generated External ID."
                            : "Requires a dedicated rotating OIDC token mounted by your administrator."}{" "}
                        Resource names and versioning samples are shared with
                        your configured AI model.
                    </p>
                    <div className="grid gap-3 md:grid-cols-2">
                        {Object.entries({
                            name: "Environment name",
                            ...fields[provider],
                            buckets:
                                storage[provider] +
                                " (comma-separated, up to 20)",
                        }).map(([key, label]) => (
                            <label key={key}>
                                {label}
                                <Input
                                    name={key}
                                    required
                                    maxLength={key === "name" ? 48 : 1500}
                                />
                            </label>
                        ))}
                    </div>
                    <Button
                        disabled={busy}
                        type="submit"
                        variant="primary"
                        size="sm">
                        Save environment
                    </Button>
                </form>
            )}
        </>
    );
}
