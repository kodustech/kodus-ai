"use client";

import { useEffect, useMemo, useState } from "react";
import { RuntimeEmptyState } from "@components/runtime/empty-state";
import { RuntimeSection } from "@components/runtime/section";
import { StatusChip } from "@components/runtime/status-chip";
import { Button } from "@components/ui/button";
import {
    Command,
    CommandInput,
    CommandItem,
    CommandList,
} from "@components/ui/command";
import { Input } from "@components/ui/input";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@components/ui/popover";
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
import type {
    CatalogPage,
    ProofFlow,
    ProofSpec,
    SpecEvent,
} from "@libs/runtime/contracts/views/proof-flows";
import { suiteCatalogRequest } from "@services/runtime/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
    ChevronDownIcon,
    ChevronUpIcon,
    HistoryIcon,
    LayersIcon,
    PlusIcon,
    ShieldAlertIcon,
    ShieldCheckIcon,
    Trash2Icon,
    XIcon,
} from "lucide-react";
import { randomId } from "src/core/utils/random-id";

const PAGE_SIZE = 25;

export interface ProofFlowRepoOption {
    repositoryId: string;
    label: string;
}

type ChangeFn = (
    method: "PATCH" | "POST" | "PUT" | "DELETE",
    path: string,
    body: object,
    successMessage?: string,
) => void;

type SpecFilter = "all" | "quarantined" | "active" | "unmapped";

function useCatalogPage<T>(id: string, path: string, page: number) {
    return useQuery({
        queryKey: ["proof-flows", id, path, page],
        queryFn: () =>
            suiteCatalogRequest<CatalogPage<T>>(
                id,
                path +
                    (path.includes("?") ? "&" : "?") +
                    new URLSearchParams({
                        limit: String(PAGE_SIZE),
                        offset: String(page * PAGE_SIZE),
                    }),
            ),
    });
}

function PaginationBar({
    page,
    total,
    onChange,
}: {
    page: number;
    total: number;
    onChange: (page: number) => void;
}) {
    if (total <= PAGE_SIZE && page === 0) return null;
    const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
    const btnClass =
        "border-card-lv3/60 text-text-secondary hover:bg-card-lv2 hover:text-text-primary cursor-pointer rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40";
    return (
        <nav
            aria-label="Pagination"
            className="border-card-lv3/40 flex items-center justify-between border-t pt-3 text-xs">
            <span className="text-text-tertiary tabular-nums">
                Page {page + 1} of {totalPages} · {total}
            </span>
            <div className="flex items-center gap-1.5">
                <button
                    type="button"
                    className={btnClass}
                    disabled={page === 0}
                    onClick={() => onChange(page - 1)}>
                    Previous
                </button>
                <button
                    type="button"
                    className={btnClass}
                    disabled={(page + 1) * PAGE_SIZE >= total}
                    onClick={() => onChange(page + 1)}>
                    Next
                </button>
            </div>
        </nav>
    );
}

function SpecHistoryPanel({ id, spec }: { id: string; spec: ProofSpec }) {
    const [page, setPage] = useState(0);
    const events = useCatalogPage<SpecEvent>(
        id,
        "specs/events?" +
            new URLSearchParams({
                repositoryId: spec.repositoryId,
                spec: spec.spec,
            }),
        page,
    );

    return (
        <div className="bg-card-lv2/60 border-card-lv3 mt-3 rounded-lg border p-3 text-xs">
            <p className="text-text-secondary mb-2 font-medium">
                Audit history
            </p>
            {events.isError ? (
                <p className="text-danger">Could not load history.</p>
            ) : events.isPending ? (
                <p className="text-text-tertiary">Loading history…</p>
            ) : events.data?.total === 0 ? (
                <p className="text-text-tertiary">No events recorded yet.</p>
            ) : (
                <ul className="divide-card-lv3 divide-y">
                    {events.data?.items.map((e) => (
                        <li
                            key={e.eventKey}
                            className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5">
                            <span className="text-text-tertiary tabular-nums">
                                {new Date(e.createdAt).toLocaleString()}
                            </span>
                            <span className="text-text-primary font-medium">
                                {e.actor}
                            </span>
                            <span className="text-text-secondary">
                                {e.fromState} → {e.toState}
                            </span>
                            {e.reason && (
                                <span className="text-text-tertiary">
                                    · {e.reason}
                                </span>
                            )}
                        </li>
                    ))}
                </ul>
            )}
            <PaginationBar
                page={page}
                total={events.data?.total ?? 0}
                onChange={setPage}
            />
        </div>
    );
}

function FlowFormCard({
    flow,
    onSubmit,
    onCancel,
    pending,
}: {
    flow?: ProofFlow;
    onSubmit: (name: string, description: string) => void;
    onCancel?: () => void;
    pending: boolean;
}) {
    const [name, setName] = useState(flow?.name ?? "");
    const [description, setDescription] = useState(flow?.description ?? "");

    return (
        <form
            className="bg-card-lv2/70 border-card-lv3 flex flex-col gap-3 rounded-xl border p-4"
            onSubmit={(e) => {
                e.preventDefault();
                const trimmed = name.trim();
                if (!trimmed) return;
                onSubmit(trimmed, description.trim());
                if (!flow) {
                    setName("");
                    setDescription("");
                }
            }}>
            <div className="grid gap-3 sm:grid-cols-2">
                <div className="flex flex-col gap-1">
                    <label className="text-text-secondary text-xs font-medium">
                        Flow name
                    </label>
                    <Input
                        size="md"
                        aria-label="Flow name"
                        name="name"
                        placeholder="e.g. Checkout with coupon"
                        required
                        maxLength={160}
                        value={name}
                        onChange={(e) => setName(e.target.value)}
                    />
                </div>
                <div className="flex flex-col gap-1">
                    <label className="text-text-secondary text-xs font-medium">
                        Description (optional)
                    </label>
                    <Input
                        size="md"
                        aria-label="Description"
                        name="description"
                        placeholder="Checkout from cart to order confirmation"
                        maxLength={2000}
                        value={description}
                        onChange={(e) => setDescription(e.target.value)}
                    />
                </div>
            </div>
            <div className="flex items-center justify-end gap-2">
                {onCancel && (
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        onClick={onCancel}>
                        Cancel
                    </Button>
                )}
                <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    loading={pending}>
                    {flow ? "Save changes" : "Create flow"}
                </Button>
            </div>
        </form>
    );
}

export function SyncFromRepo({ id }: { id: string }) {
    const cache = useQueryClient();
    const sync = useMutation({
        mutationFn: () =>
            suiteCatalogRequest<{
                discoveredSpecs: number;
                discoveredFlows: number;
            }>(id, "flows/sync", "POST"),
        onSuccess: (data) => {
            toast({
                variant: "success",
                title: `Discovered ${data.discoveredSpecs} specs in ${data.discoveredFlows} flows`,
            });
            for (const delay of [0, 1000, 3000, 8000, 15000])
                setTimeout(() => {
                    void cache.invalidateQueries({
                        queryKey: ["proof-flows", id],
                    });
                }, delay);
        },
        onError: () =>
            toast({ variant: "danger", title: "Could not sync repository" }),
    });
    return (
        <Button
            variant="secondary"
            size="md"
            loading={sync.isPending}
            onClick={() => sync.mutate()}>
            Sync from repo
        </Button>
    );
}

function FlowCard({
    environmentId,
    flow,
    manage,
    repos,
    change,
    pending,
}: {
    environmentId: string;
    flow: ProofFlow;
    manage: boolean;
    repos: ProofFlowRepoOption[];
    change: ChangeFn;
    pending: boolean;
}) {
    const [expanded, setExpanded] = useState(false);
    const [specPath, setSpecPath] = useState("");
    const [repoId, setRepoId] = useState(repos[0]?.repositoryId ?? "");

    useEffect(() => {
        if (!repoId && repos[0]) setRepoId(repos[0].repositoryId);
    }, [repoId, repos]);

    const [pickerOpen, setPickerOpen] = useState(false);
    const [query, setQuery] = useState("");
    const tracked = useQuery({
        queryKey: ["proof-flows", environmentId, "spec-options"],
        enabled: pickerOpen,
        queryFn: async () => {
            const items: ProofSpec[] = [];
            for (;;) {
                const page = await suiteCatalogRequest<CatalogPage<ProofSpec>>(
                    environmentId,
                    `specs?limit=100&offset=${items.length}`,
                );
                items.push(...page.items);
                if (!page.items.length || items.length >= page.total)
                    return items;
            }
        },
    });
    const options = (tracked.data ?? []).filter(
        (s) =>
            s.repositoryId === repoId &&
            !flow.specs.some(
                (m) => m.repositoryId === repoId && m.spec === s.spec,
            ) &&
            s.spec.toLowerCase().includes(query.trim().toLowerCase()),
    );
    const pick = (path: string) => {
        setSpecPath(path);
        setPickerOpen(false);
        setQuery("");
    };

    const repoLabel = (id: string) =>
        repos.find((r) => r.repositoryId === id)?.label ?? id;

    const healthTone =
        flow.health.quarantinedCount > 0
            ? "warning"
            : flow.health.totalSpecs > 0
              ? "success"
              : "neutral";
    const healthLabel =
        flow.health.quarantinedCount > 0
            ? `${flow.health.quarantinedCount} quarantined`
            : flow.health.totalSpecs > 0
              ? "Healthy"
              : "No specs";

    const handleAssignSpec = (e: React.FormEvent) => {
        e.preventDefault();
        const trimmedSpec = specPath.trim();
        const targetRepo = repoId.trim();
        if (!trimmedSpec || !targetRepo) return;
        if (
            flow.specs.some(
                (m) => m.repositoryId === targetRepo && m.spec === trimmedSpec,
            )
        ) {
            toast({
                variant: "info",
                title: "Spec already mapped to this flow",
            });
            return;
        }
        change(
            "PUT",
            `flows/${flow.flowId}/specs`,
            {
                version: flow.version,
                specs: [
                    ...flow.specs.map(({ repositoryId, spec, mappedSha }) => ({
                        repositoryId,
                        spec,
                        ...(mappedSha ? { mappedSha } : {}),
                    })),
                    { repositoryId: targetRepo, spec: trimmedSpec },
                ],
            },
            "Spec mapped to flow",
        );
        setSpecPath("");
    };

    const handleRemoveSpec = (targetRepo: string, targetSpec: string) => {
        change(
            "PUT",
            `flows/${flow.flowId}/specs`,
            {
                version: flow.version,
                specs: flow.specs
                    .filter(
                        (m) =>
                            m.repositoryId !== targetRepo ||
                            m.spec !== targetSpec,
                    )
                    .map(({ repositoryId, spec, mappedSha }) => ({
                        repositoryId,
                        spec,
                        ...(mappedSha ? { mappedSha } : {}),
                    })),
            },
            "Spec removed from flow",
        );
    };

    const visibleSpecs = expanded ? flow.specs : flow.specs.slice(0, 3);
    const hiddenCount = Math.max(0, flow.specs.length - visibleSpecs.length);

    return (
        <div className="bg-card-lv2/40 border-card-lv3 rounded-xl border px-4 py-3 transition-colors">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                        <strong className="text-text-primary text-sm font-semibold">
                            {flow.name}
                        </strong>
                        <StatusChip tone={healthTone}>{healthLabel}</StatusChip>
                        <span className="text-text-tertiary text-xs tabular-nums">
                            {flow.health.totalSpecs}{" "}
                            {flow.health.totalSpecs === 1 ? "spec" : "specs"}
                        </span>
                    </div>
                    {flow.description && (
                        <p className="text-text-secondary text-xs">
                            {flow.description}
                        </p>
                    )}
                    {visibleSpecs.length > 0 && (
                        <div className="flex flex-wrap items-center gap-1.5 pt-1">
                            {visibleSpecs.map((m) => {
                                const shortName =
                                    m.spec.split("/").at(-1) ?? m.spec;
                                return (
                                    <span
                                        key={`${m.repositoryId}:${m.spec}`}
                                        title={m.spec}
                                        className="bg-card-lv2 text-text-secondary border-card-lv3 inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 font-mono text-[11px]">
                                        <span>
                                            {expanded ? m.spec : shortName}
                                        </span>
                                        {repos.length > 1 && (
                                            <span className="text-text-tertiary font-sans">
                                                ({repoLabel(m.repositoryId)})
                                            </span>
                                        )}
                                        {manage && expanded && (
                                            <button
                                                type="button"
                                                aria-label={`Remove ${m.spec}`}
                                                onClick={() =>
                                                    handleRemoveSpec(
                                                        m.repositoryId,
                                                        m.spec,
                                                    )
                                                }
                                                className="text-text-tertiary hover:text-danger transition-colors">
                                                <XIcon className="size-3" />
                                            </button>
                                        )}
                                    </span>
                                );
                            })}
                            {hiddenCount > 0 && (
                                <button
                                    type="button"
                                    onClick={() => setExpanded(true)}
                                    className="text-text-tertiary hover:text-text-primary px-1.5 py-0.5 text-xs transition-colors">
                                    +{hiddenCount} more
                                </button>
                            )}
                        </div>
                    )}
                </div>

                {manage && (
                    <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => setExpanded((v) => !v)}>
                        {expanded ? "Close" : "Manage"}
                        {expanded ? (
                            <ChevronUpIcon className="size-3.5" />
                        ) : (
                            <ChevronDownIcon className="size-3.5" />
                        )}
                    </Button>
                )}
            </div>

            {manage && expanded && (
                <div className="border-card-lv3 mt-4 flex flex-col gap-4 border-t pt-4">
                    <FlowFormCard
                        key={flow.version}
                        flow={flow}
                        pending={pending}
                        onSubmit={(name, description) =>
                            change(
                                "PATCH",
                                `flows/${flow.flowId}`,
                                { name, description, version: flow.version },
                                "Flow updated",
                            )
                        }
                    />

                    <form
                        onSubmit={handleAssignSpec}
                        className="flex flex-wrap items-end gap-2">
                        {repos.length > 1 ? (
                            <div className="flex flex-col gap-1">
                                <label className="text-text-secondary text-xs font-medium">
                                    Repository
                                </label>
                                <select
                                    aria-label="Repository"
                                    value={repoId}
                                    onChange={(e) => setRepoId(e.target.value)}
                                    className="bg-card-lv2 text-text-primary ring-card-lv3 h-10 rounded-xl px-3 text-sm ring-1">
                                    {repos.map((r) => (
                                        <option
                                            key={r.repositoryId}
                                            value={r.repositoryId}>
                                            {r.label}
                                        </option>
                                    ))}
                                </select>
                            </div>
                        ) : repos.length === 0 ? (
                            <div className="flex min-w-44 flex-col gap-1">
                                <label className="text-text-secondary text-xs font-medium">
                                    Repository ID
                                </label>
                                <Input
                                    size="md"
                                    name="repositoryId"
                                    required
                                    placeholder="Repository ID"
                                    aria-label="Repository ID"
                                    value={repoId}
                                    onChange={(e) => setRepoId(e.target.value)}
                                />
                            </div>
                        ) : null}
                        <div className="flex min-w-60 flex-1 flex-col gap-1">
                            <label className="text-text-secondary text-xs font-medium">
                                Map spec file from repository
                            </label>
                            <Popover
                                open={pickerOpen}
                                onOpenChange={setPickerOpen}>
                                <PopoverTrigger asChild>
                                    <Button
                                        type="button"
                                        role="combobox"
                                        aria-label="Spec path"
                                        aria-expanded={pickerOpen}
                                        variant="secondary"
                                        size="md">
                                        {specPath || "Choose a spec"}
                                    </Button>
                                </PopoverTrigger>
                                <PopoverContent
                                    className="overflow-hidden p-0"
                                    align="start">
                                    <Command shouldFilter={false}>
                                        <CommandInput
                                            placeholder="Search specs"
                                            value={query}
                                            onValueChange={setQuery}
                                        />
                                        <CommandList>
                                            {options.map((s) => (
                                                <CommandItem
                                                    key={s.spec}
                                                    value={s.spec}
                                                    onSelect={() =>
                                                        pick(s.spec)
                                                    }>
                                                    {s.spec}
                                                </CommandItem>
                                            ))}
                                            {!options.length &&
                                                query.trim() && (
                                                    <CommandItem
                                                        onSelect={() =>
                                                            pick(query.trim())
                                                        }>
                                                        Map '{query.trim()}'
                                                    </CommandItem>
                                                )}
                                        </CommandList>
                                    </Command>
                                </PopoverContent>
                            </Popover>
                        </div>
                        <Button
                            type="submit"
                            variant="secondary"
                            size="md"
                            loading={pending}>
                            <PlusIcon className="size-4" />
                            Map spec
                        </Button>
                    </form>

                    <div className="flex justify-end">
                        <Button
                            type="button"
                            variant="ghost"
                            size="sm"
                            className="text-danger hover:text-danger"
                            onClick={() => {
                                if (
                                    window.confirm(
                                        `Delete flow "${flow.name}"? Specs and their history are kept.`,
                                    )
                                ) {
                                    change(
                                        "DELETE",
                                        `flows/${flow.flowId}`,
                                        { version: flow.version },
                                        "Flow deleted",
                                    );
                                }
                            }}>
                            <Trash2Icon className="size-3.5" />
                            Delete flow
                        </Button>
                    </div>
                </div>
            )}
        </div>
    );
}

function SpecRow({
    id,
    spec,
    manage,
    flows,
    repos,
    change,
    pending,
}: {
    id: string;
    spec: ProofSpec;
    manage: boolean;
    flows: ProofFlow[];
    repos: ProofFlowRepoOption[];
    change: ChangeFn;
    pending: boolean;
}) {
    const [showHistory, setShowHistory] = useState(false);
    const [showAudit, setShowAudit] = useState(false);
    const [showFlows, setShowFlows] = useState(false);
    const [reason, setReason] = useState("");

    const repoLabel =
        repos.find((r) => r.repositoryId === spec.repositoryId)?.label ??
        spec.repositoryId;
    const isQuarantined = spec.state === "quarantined";

    return (
        <>
            <TableRow className="group">
                <TableCell className="max-w-md py-2.5">
                    <div className="flex flex-col gap-0.5">
                        <span className="text-text-primary font-mono text-xs break-all">
                            {spec.spec}
                        </span>
                        {repos.length > 1 && (
                            <span className="text-text-tertiary text-[11px]">
                                {repoLabel}
                            </span>
                        )}
                    </div>
                </TableCell>
                <TableCell className="py-2.5">
                    <div className="flex flex-wrap items-center gap-2">
                        <StatusChip
                            tone={isQuarantined ? "warning" : "success"}>
                            {isQuarantined ? "Quarantined" : "Active"}
                        </StatusChip>
                        {isQuarantined && (
                            <span className="text-text-secondary text-xs tabular-nums">
                                {spec.greenStreak} / 3 on main
                            </span>
                        )}
                        {(spec.reason || spec.lastStatus) && (
                            <span className="text-text-tertiary text-xs">
                                {spec.reason ?? spec.lastStatus}
                            </span>
                        )}
                    </div>
                </TableCell>
                <TableCell className="py-2.5">
                    <div className="flex flex-col gap-1">
                        <div className="flex flex-wrap items-center gap-1.5">
                            {spec.flows.length > 0 ? (
                                spec.flows.map((f) => (
                                    <span
                                        key={f.flowId}
                                        className="bg-card-lv2 text-text-secondary rounded-md px-2 py-0.5 text-xs">
                                        {f.name}
                                    </span>
                                ))
                            ) : (
                                <span className="text-text-tertiary text-xs">
                                    —
                                </span>
                            )}
                            {manage && flows.length > 0 && (
                                <button
                                    type="button"
                                    onClick={() => setShowFlows((v) => !v)}
                                    className="text-text-tertiary hover:text-text-primary cursor-pointer px-1 text-xs transition-colors">
                                    {showFlows ? "Done" : "Edit"}
                                </button>
                            )}
                        </div>
                        {manage && showFlows && (
                            <div className="bg-card-lv2 border-card-lv3 mt-1 flex flex-col gap-1.5 rounded-lg border p-2.5">
                                {flows.map((f) => {
                                    const included = f.specs.some(
                                        (m) =>
                                            m.spec === spec.spec &&
                                            m.repositoryId ===
                                                spec.repositoryId,
                                    );
                                    const rest = f.specs
                                        .filter(
                                            (m) =>
                                                m.spec !== spec.spec ||
                                                m.repositoryId !==
                                                    spec.repositoryId,
                                        )
                                        .map((m) => ({
                                            repositoryId: m.repositoryId,
                                            spec: m.spec,
                                            ...(m.mappedSha
                                                ? { mappedSha: m.mappedSha }
                                                : {}),
                                        }));
                                    return (
                                        <label
                                            key={f.flowId}
                                            className="text-text-primary flex cursor-pointer items-center gap-2 text-xs">
                                            <input
                                                type="checkbox"
                                                checked={included}
                                                onChange={() =>
                                                    change(
                                                        "PUT",
                                                        `flows/${f.flowId}/specs`,
                                                        {
                                                            version: f.version,
                                                            specs: included
                                                                ? rest
                                                                : [
                                                                      ...rest,
                                                                      {
                                                                          repositoryId:
                                                                              spec.repositoryId,
                                                                          spec: spec.spec,
                                                                      },
                                                                  ],
                                                        },
                                                        included
                                                            ? `Removed from ${f.name}`
                                                            : `Added to ${f.name}`,
                                                    )
                                                }
                                            />
                                            <span>{f.name}</span>
                                        </label>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                </TableCell>
                <TableCell className="py-2.5 text-right">
                    <div className="flex items-center justify-end gap-1">
                        <button
                            type="button"
                            onClick={() => setShowHistory((v) => !v)}
                            className="text-text-secondary hover:bg-card-lv2 hover:text-text-primary cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors">
                            History
                        </button>
                        {manage && (
                            <button
                                type="button"
                                onClick={() => setShowAudit((v) => !v)}
                                className={
                                    isQuarantined
                                        ? "text-text-secondary hover:bg-card-lv2 hover:text-text-primary cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors"
                                        : "text-text-secondary hover:bg-warning/10 hover:text-warning cursor-pointer rounded-md px-2 py-1 text-xs font-medium transition-colors"
                                }>
                                {isQuarantined ? "Release" : "Quarantine"}
                            </button>
                        )}
                    </div>
                </TableCell>
            </TableRow>

            {(showAudit || showHistory) && (
                <TableRow>
                    <TableCell colSpan={4} className="bg-card-lv2/30 py-3">
                        {manage && showAudit && (
                            <form
                                className="flex flex-wrap items-center gap-2"
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    const trimmed = reason.trim();
                                    if (!trimmed) return;
                                    change(
                                        "POST",
                                        "specs/quarantine",
                                        {
                                            spec: spec.spec,
                                            repositoryId: spec.repositoryId,
                                            state: isQuarantined
                                                ? "active"
                                                : "quarantined",
                                            expectedVersion: spec.version,
                                            reason: trimmed,
                                        },
                                        isQuarantined
                                            ? "Release requested"
                                            : "Quarantine requested",
                                    );
                                    setReason("");
                                    setShowAudit(false);
                                }}>
                                <div className="min-w-64 flex-1">
                                    <Input
                                        size="md"
                                        name="reason"
                                        aria-label="Reason"
                                        placeholder={
                                            isQuarantined
                                                ? "Why is this spec safe to release?"
                                                : "Why should this spec be quarantined?"
                                        }
                                        maxLength={500}
                                        required
                                        value={reason}
                                        onChange={(e) =>
                                            setReason(e.target.value)
                                        }
                                    />
                                </div>
                                <Button
                                    type="submit"
                                    variant="primary"
                                    size="sm"
                                    loading={pending}>
                                    Confirm
                                </Button>
                                <Button
                                    type="button"
                                    variant="ghost"
                                    size="sm"
                                    onClick={() => setShowAudit(false)}>
                                    Cancel
                                </Button>
                            </form>
                        )}
                        {showHistory && (
                            <SpecHistoryPanel id={id} spec={spec} />
                        )}
                    </TableCell>
                </TableRow>
            )}
        </>
    );
}

export function ProofFlows({
    id,
    manage,
    repos = [],
    createOpen,
    onCreateOpenChange,
}: {
    id: string;
    manage: boolean;
    repos?: ProofFlowRepoOption[];
    createOpen?: boolean;
    onCreateOpenChange?: (open: boolean) => void;
}) {
    const [flowPage, setFlowPage] = useState(0);
    const [specPage, setSpecPage] = useState(0);
    const [specFilter, setSpecFilter] = useState<SpecFilter>("all");
    const [internalCreateOpen, setInternalCreateOpen] = useState(false);

    const isCreateOpen = createOpen ?? internalCreateOpen;
    const setCreateOpen = onCreateOpenChange ?? setInternalCreateOpen;

    const flows = useCatalogPage<ProofFlow>(id, "flows", flowPage);
    const specs = useCatalogPage<ProofSpec>(id, "specs", specPage);
    const cache = useQueryClient();
    const [refreshStarted, setRefreshStarted] = useState(0);

    useEffect(() => {
        if (!refreshStarted) return;
        const timers = [1000, 3000, 8000, 15000].map((delay) =>
            setTimeout(() => {
                void cache.invalidateQueries({ queryKey: ["proof-flows", id] });
            }, delay),
        );
        return () => timers.forEach(clearTimeout);
    }, [refreshStarted, cache, id]);

    const mutation = useMutation({
        mutationFn: (input: {
            method: Parameters<ChangeFn>[0];
            path: string;
            body: object;
            successMessage?: string;
        }) => suiteCatalogRequest(id, input.path, input.method, input.body),
        onSuccess: (_data, vars) => {
            setRefreshStarted(Date.now());
            void cache.invalidateQueries({ queryKey: ["proof-flows", id] });
            toast({
                variant: "success",
                title: vars.successMessage ?? "Change requested",
                description: "The worker is applying it now.",
            });
        },
        onError: () => {
            toast({
                variant: "danger",
                title: "Could not submit change",
                description:
                    "Another update may have landed first. Refresh and try again.",
            });
        },
    });

    const change: ChangeFn = (method, path, body, successMessage) =>
        mutation.mutate({
            method,
            path,
            body: { ...body, requestId: randomId() },
            successMessage,
        });

    const allSpecs = specs.data?.items ?? [];
    const quarantinedCount = useMemo(
        () => allSpecs.filter((s) => s.state === "quarantined").length,
        [allSpecs],
    );
    const filteredSpecs = useMemo(() => {
        if (specFilter === "quarantined")
            return allSpecs.filter((s) => s.state === "quarantined");
        if (specFilter === "active")
            return allSpecs.filter((s) => s.state === "active");
        if (specFilter === "unmapped")
            return allSpecs.filter((s) => s.flows.length === 0);
        return allSpecs;
    }, [allSpecs, specFilter]);

    return (
        <div className="flex flex-col gap-6">
            {/* Compact KPI strip */}
            <div className="grid gap-3 sm:grid-cols-3">
                <div className="bg-card-lv1 border-card-lv3 flex items-center justify-between rounded-xl border px-4 py-3">
                    <div>
                        <p className="text-text-tertiary text-xs">Flows</p>
                        <p className="text-text-primary text-xl font-semibold tabular-nums">
                            {flows.data?.total ?? 0}
                        </p>
                    </div>
                    <LayersIcon className="text-text-tertiary size-5" />
                </div>
                <div className="bg-card-lv1 border-card-lv3 flex items-center justify-between rounded-xl border px-4 py-3">
                    <div>
                        <p className="text-text-tertiary text-xs">
                            Tracked specs
                        </p>
                        <p className="text-text-primary text-xl font-semibold tabular-nums">
                            {specs.data?.total ?? 0}
                        </p>
                    </div>
                    <ShieldCheckIcon className="text-text-tertiary size-5" />
                </div>
                <div className="bg-card-lv1 border-card-lv3 flex items-center justify-between rounded-xl border px-4 py-3">
                    <div>
                        <p className="text-text-tertiary text-xs">
                            Quarantined
                        </p>
                        <p
                            className={`text-xl font-semibold tabular-nums ${quarantinedCount > 0 ? "text-warning" : "text-text-primary"}`}>
                            {quarantinedCount}
                        </p>
                    </div>
                    <ShieldAlertIcon
                        className={`size-5 ${quarantinedCount > 0 ? "text-warning" : "text-text-tertiary"}`}
                    />
                </div>
            </div>

            {/* Flows section */}
            <RuntimeSection
                id="flows-catalog"
                title="Flows"
                description="Group test specs from your repository into business journeys."
                aside={
                    manage && !isCreateOpen ? (
                        <div className="flex gap-2">
                            {createOpen === undefined && (
                                <SyncFromRepo id={id} />
                            )}
                            <Button
                                variant="primary"
                                size="sm"
                                onClick={() => setCreateOpen(true)}>
                                <PlusIcon className="size-4" />
                                New flow
                            </Button>
                        </div>
                    ) : undefined
                }>
                {manage && isCreateOpen && (
                    <FlowFormCard
                        pending={mutation.isPending}
                        onCancel={() => setCreateOpen(false)}
                        onSubmit={(name, description) => {
                            change(
                                "POST",
                                "flows",
                                { name, description },
                                "Flow created",
                            );
                            setCreateOpen(false);
                        }}
                    />
                )}

                {flows.isPending ? (
                    <div className="flex flex-col gap-3">
                        <Skeleton className="h-16 w-full rounded-xl" />
                        <Skeleton className="h-16 w-full rounded-xl" />
                    </div>
                ) : flows.isError ? (
                    <p role="alert" className="text-danger text-sm">
                        Could not load flows.
                    </p>
                ) : flows.data?.total === 0 ? (
                    <RuntimeEmptyState title="No flows yet">
                        Create a flow (e.g. Checkout, Login, Billing) and map
                        specs from your repository to track health and
                        quarantine together.
                    </RuntimeEmptyState>
                ) : (
                    <div className="flex flex-col gap-3">
                        {flows.data?.items.map((f) => (
                            <FlowCard
                                key={f.flowId}
                                environmentId={id}
                                flow={f}
                                manage={manage}
                                repos={repos}
                                change={change}
                                pending={mutation.isPending}
                            />
                        ))}
                    </div>
                )}

                <PaginationBar
                    page={flowPage}
                    total={flows.data?.total ?? 0}
                    onChange={setFlowPage}
                />
            </RuntimeSection>

            {/* Specs & Quarantine section */}
            <RuntimeSection
                id="specs-quarantine"
                title="Specs"
                aside={
                    <div className="bg-card-lv2 inline-flex rounded-lg p-0.5 text-xs">
                        {(
                            [
                                ["all", "All"],
                                ["quarantined", "Quarantined"],
                                ["active", "Active"],
                                ["unmapped", "Unmapped"],
                            ] as const
                        ).map(([key, label]) => (
                            <button
                                key={key}
                                type="button"
                                onClick={() => setSpecFilter(key)}
                                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                                    specFilter === key
                                        ? "bg-card-lv1 text-text-primary shadow-xs"
                                        : "text-text-secondary hover:text-text-primary"
                                }`}>
                                {label}
                            </button>
                        ))}
                    </div>
                }>
                {specs.isPending ? (
                    <Skeleton className="h-32 w-full rounded-xl" />
                ) : specs.isError ? (
                    <p role="alert" className="text-danger text-sm">
                        Could not load specs.
                    </p>
                ) : filteredSpecs.length === 0 ? (
                    <RuntimeEmptyState
                        title={
                            specFilter === "all"
                                ? "No specs tracked yet"
                                : `No ${specFilter} specs`
                        }>
                        {specFilter === "all"
                            ? "Specs appear automatically after the first flow run, or when you map a spec file to a flow above."
                            : "Try switching the filter above."}
                    </RuntimeEmptyState>
                ) : (
                    <TableContainer>
                        <Table>
                            <TableHeader>
                                <TableRow>
                                    <TableHead>Spec</TableHead>
                                    <TableHead>Status</TableHead>
                                    <TableHead>Flows</TableHead>
                                    <TableHead className="text-right">
                                        Actions
                                    </TableHead>
                                </TableRow>
                            </TableHeader>
                            <TableBody>
                                {filteredSpecs.map((s) => (
                                    <SpecRow
                                        key={`${s.repositoryId}:${s.spec}`}
                                        id={id}
                                        spec={s}
                                        manage={manage}
                                        flows={flows.data?.items ?? []}
                                        repos={repos}
                                        change={change}
                                        pending={mutation.isPending}
                                    />
                                ))}
                            </TableBody>
                        </Table>
                    </TableContainer>
                )}

                <PaginationBar
                    page={specPage}
                    total={specs.data?.total ?? 0}
                    onChange={setSpecPage}
                />
            </RuntimeSection>
        </div>
    );
}
