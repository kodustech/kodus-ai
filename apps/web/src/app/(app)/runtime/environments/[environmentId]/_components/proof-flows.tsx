"use client";

import { useEffect, useMemo, useState } from "react";
import { RuntimeEmptyState } from "@components/runtime/empty-state";
import { RuntimeSection } from "@components/runtime/section";
import { StatusChip } from "@components/runtime/status-chip";
import { Button } from "@components/ui/button";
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
import type {
    CatalogPage,
    ProofFlow,
    ProofSpec,
    SpecEvent,
} from "@libs/runtime/contracts/views/proof-flows";
import { suiteCatalogRequest } from "@services/runtime/api";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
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

function QuarantinePolicyControls({
    id,
    manage,
    change,
    pending,
}: {
    id: string;
    manage: boolean;
    change: ChangeFn;
    pending: boolean;
}) {
    const policy = useQuery({
        queryKey: ["proof-flows", id, "quarantine-policy"],
        queryFn: () =>
            suiteCatalogRequest<{
                autoEntry: boolean;
                entryFlakyCount: number;
                recoveryTarget: number;
                version: number;
            }>(id, "quarantine-policy"),
    });
    const [autoEntry, setAutoEntry] = useState(true);
    const [entryFlakyCount, setEntryFlakyCount] = useState<number | "">(1);
    const [recoveryTarget, setRecoveryTarget] = useState<number | "">(3);
    useEffect(() => {
        if (policy.data) {
            setAutoEntry(policy.data.autoEntry);
            setEntryFlakyCount(policy.data.entryFlakyCount);
            setRecoveryTarget(policy.data.recoveryTarget);
        }
    }, [policy.data]);
    if (!policy.data) return null;
    return (
        <form
            className="border-card-lv3/60 flex flex-wrap items-end gap-3 rounded-lg border p-3 text-xs"
            onSubmit={(e) => {
                e.preventDefault();
                if (
                    !e.currentTarget.checkValidity() ||
                    entryFlakyCount === "" ||
                    recoveryTarget === ""
                )
                    return;
                change(
                    "PUT",
                    "quarantine-policy",
                    {
                        version: policy.data.version,
                        autoEntry,
                        entryFlakyCount,
                        recoveryTarget,
                        reason: "Environment quarantine policy updated",
                    },
                    "Quarantine policy update requested",
                );
            }}
        >
            <label className="flex items-center gap-2">
                <input
                    type="checkbox"
                    checked={autoEntry}
                    disabled={!manage || pending}
                    onChange={(e) => setAutoEntry(e.target.checked)}
                />
                Automatic entry for flaky tests
            </label>
            <label className="flex flex-col gap-1">
                Distinct commits with a flaky failure before entry
                <input
                    required
                    type="number"
                    min={1}
                    max={20}
                    value={entryFlakyCount}
                    disabled={!manage || pending}
                    onChange={(e) =>
                        setEntryFlakyCount(
                            e.target.value === "" ? "" : e.target.valueAsNumber,
                        )
                    }
                />
            </label>
            <label className="flex flex-col gap-1">
                Clean main runs before release
                <input
                    required
                    type="number"
                    min={1}
                    max={20}
                    value={recoveryTarget}
                    disabled={!manage || pending}
                    onChange={(e) =>
                        setRecoveryTarget(
                            e.target.value === "" ? "" : e.target.valueAsNumber,
                        )
                    }
                />
            </label>
            {manage && (
                <Button
                    type="submit"
                    variant="primary"
                    size="sm"
                    loading={pending}
                >
                    Save policy
                </Button>
            )}
        </form>
    );
}

function useCatalogPage<T>(id: string, path: string, page: number) {
    return useQuery({
        queryKey: ["proof-flows", id, path, page],
        placeholderData: (previousData) => previousData,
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
                            key={JSON.stringify([e.title, e.eventKey])}
                            className="flex flex-wrap items-center gap-x-2 gap-y-1 py-1.5">
                            <span className="text-text-tertiary tabular-nums">
                                {new Date(e.createdAt).toLocaleString()}
                            </span>
                            <span className="text-text-primary font-medium">
                                {e.actor}
                            </span>
                            {e.title && <span className="break-all">{e.title}</span>}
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

    const [testTitle, setTestTitle] = useState("");
    const [signature, setSignature] = useState("");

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
                        {spec.legacySpecQuarantine && (
                            <span className="text-warning text-xs">
                                Legacy spec quarantine no longer applies. Enroll individual tests to suppress known failures.
                            </span>
                        )}
                        {spec.tests ? (
                            <StatusChip tone={isQuarantined ? "warning" : "success"}>
                                {spec.tests.filter((test) => test.state === "quarantined").length}{" "}
                                tests quarantined
                            </StatusChip>
                        ) : (
                            <span>Quarantine data unavailable</span>
                        )}
                        {isQuarantined && (
                            <span className="text-text-secondary text-xs tabular-nums">
                                {spec.greenStreak} / {spec.recoveryTarget} on main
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
                                Manage tests
                            </button>
                        )}
                    </div>
                </TableCell>
            </TableRow>

            {(showAudit || showHistory) && (
                <TableRow>
                    <TableCell colSpan={4} className="bg-card-lv2/30 py-3">
                        {manage && showAudit && (
                            <div className="flex flex-col gap-3">
                                <p className="text-text-secondary text-xs">
                                    A quarantine only covers one test and one
                                    known error signature. Tests keep running.
                                </p>
                                {(spec.tests ?? []).map((t) => (
                                    <div
                                        key={t.title}
                                        className="flex flex-wrap items-center gap-2 text-xs">
                                        <span className="text-text-primary font-mono">
                                            {t.title}
                                        </span>
                                        <span>{t.state}</span>
                                        <span>{t.policy}</span>
                                        {t.signature?.startsWith("[pw:") &&
                                            !/^\[pw:relative:[a-p]{32}\]/.test(t.signature) && (
                                                <span className="text-warning">
                                                    Older Playwright signature. Enroll the current failure again.
                                                </span>
                                            )}
                                        <select
                                            aria-label={`Policy for ${t.title}`}
                                            value={t.policy}
                                            disabled={pending}
                                            onChange={(e) =>
                                                change("PUT", "tests/policy", {
                                                    repositoryId:
                                                        spec.repositoryId,
                                                    spec: spec.spec,
                                                    title: t.title,
                                                    version: t.version,
                                                    policy: e.target.value,
                                                    reason: `Policy changed to ${e.target.value}`,
                                                })
                                            }>
                                            <option value="automatic">
                                                Automatic
                                            </option>
                                            <option
                                                value="always"
                                                disabled={!t.signature}>
                                                Always for known error
                                            </option>
                                            <option value="never">Never</option>
                                        </select>
                                        {t.state === "quarantined" && (
                                            <button
                                                type="button"
                                                disabled={pending}
                                                onClick={() =>
                                                    change(
                                                        "POST",
                                                        "tests/quarantine",
                                                        {
                                                            repositoryId:
                                                                spec.repositoryId,
                                                            spec: spec.spec,
                                                            title: t.title,
                                                            state: "active",
                                                            expectedVersion:
                                                                t.version,
                                                            reason: "Manual release",
                                                        },
                                                    )
                                                }>
                                                Release
                                            </button>
                                        )}
                                    </div>
                                ))}

                                <form
                                    className="flex flex-wrap items-center gap-2"
                                    onSubmit={(e) => {
                                        e.preventDefault();
                                        if (
                                            !testTitle.trim() ||
                                            !signature.trim() ||
                                            !reason.trim()
                                        )
                                            return;
                                        change(
                                            "POST",
                                            "tests/quarantine",
                                            {
                                                repositoryId: spec.repositoryId,
                                                spec: spec.spec,
                                                title: testTitle.trim(),
                                                signature: signature.trim(),
                                                state: "quarantined",
                                                expectedVersion:
                                                    spec.tests?.find(
                                                        (t) =>
                                                            t.title ===
                                                            testTitle.trim(),
                                                    )?.version ?? 0,
                                                reason: reason.trim(),
                                            },
                                            "Test quarantine requested",
                                        );
                                        setReason("");
                                        setTestTitle("");
                                        setSignature("");
                                    }}>
                                    <Input
                                        size="md"
                                        aria-label="Test title"
                                        placeholder="Exact test title"
                                        required
                                        maxLength={500}
                                        value={testTitle}
                                        onChange={(e) =>
                                            setTestTitle(e.target.value)
                                        }
                                    />
                                    <Input
                                        size="md"
                                        aria-label="Known error signature"
                                        placeholder="Known error signature"
                                        required
                                        maxLength={200}
                                        value={signature}
                                        onChange={(e) =>
                                            setSignature(e.target.value)
                                        }
                                    />
                                    <Input
                                        size="md"
                                        aria-label="Reason"
                                        placeholder="Reason"
                                        required
                                        maxLength={500}
                                        value={reason}
                                        onChange={(e) =>
                                            setReason(e.target.value)
                                        }
                                    />
                                    <Button
                                        type="submit"
                                        variant="primary"
                                        size="sm"
                                        loading={pending}>
                                        Quarantine test
                                    </Button>
                                </form>
                            </div>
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
    hideSync = false,
}: {
    id: string;
    manage: boolean;
    repos?: ProofFlowRepoOption[];
    hideSync?: boolean;
}) {
    const [specPage, setSpecPage] = useState(0);
    const [specFilter, setSpecFilter] = useState<SpecFilter>("all");
    const [selectedFlowId, setSelectedFlowId] = useState<string | null>(null);

    const flows = useQuery({
        queryKey: ["proof-flows", id, "flows", "all"],
        queryFn: () =>
            suiteCatalogRequest<CatalogPage<ProofFlow>>(
                id,
                "flows?limit=100&offset=0",
            ),
    });
    const specs = useCatalogPage<ProofSpec>(id, "specs", specPage);

    const isFiltered = selectedFlowId !== null || specFilter !== "all";
    const needsFullScan = isFiltered && (specs.data?.total ?? 0) > PAGE_SIZE;

    const allSpecsQuery = useQuery({
        queryKey: ["proof-flows", id, "specs", "all"],
        enabled: needsFullScan,
        queryFn: async () => {
            const batchSize = 100;
            const first = await suiteCatalogRequest<CatalogPage<ProofSpec>>(
                id,
                `specs?limit=${batchSize}&offset=0`,
            );
            if (first.items.length >= first.total || !first.items.length) {
                return first.items;
            }
            const offsets: number[] = [];
            for (let offset = batchSize; offset < first.total; offset += batchSize) {
                offsets.push(offset);
            }
            const rest = await Promise.all(
                offsets.map((offset) =>
                    suiteCatalogRequest<CatalogPage<ProofSpec>>(
                        id,
                        `specs?limit=${batchSize}&offset=${offset}`,
                    ),
                ),
            );
            return [...first.items, ...rest.flatMap((page) => page.items)];
        },
    });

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

    const flowList = flows.data?.items ?? [];

    const filteredSpecs = useMemo(() => {
        const sourceSpecs = needsFullScan
            ? (allSpecsQuery.data ?? [])
            : (specs.data?.items ?? []);
        return sourceSpecs.filter((s) => {
            if (
                selectedFlowId &&
                !s.flows.some((f) => f.flowId === selectedFlowId)
            ) {
                return false;
            }
            if (specFilter === "quarantined") return s.state === "quarantined";
            if (specFilter === "active") return s.state === "active";
            if (specFilter === "unmapped") return s.flows.length === 0;
            return true;
        });
    }, [
        needsFullScan,
        allSpecsQuery.data,
        specs.data?.items,
        selectedFlowId,
        specFilter,
    ]);

    const visibleSpecs = isFiltered
        ? filteredSpecs.slice(specPage * PAGE_SIZE, (specPage + 1) * PAGE_SIZE)
        : filteredSpecs;

    const totalSpecs = isFiltered
        ? filteredSpecs.length
        : (specs.data?.total ?? 0);

    const isLoadingSpecs =
        specs.isPending || (needsFullScan && allSpecsQuery.isPending);
    const isErrorSpecs =
        specs.isError || (needsFullScan && allSpecsQuery.isError);

    const selectFlow = (flowId: string | null) => {
        setSelectedFlowId((current) => (current === flowId ? null : flowId));
        setSpecPage(0);
    };

    const selectStatus = (next: SpecFilter) => {
        setSpecFilter(next);
        setSpecPage(0);
    };

    return (
        <RuntimeSection
            id="specs-quarantine"
            title="Specs"
            aside={
                <div className="flex flex-wrap items-center gap-2">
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
                                onClick={() => selectStatus(key)}
                                className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                                    specFilter === key
                                        ? "bg-card-lv1 text-text-primary shadow-xs"
                                        : "text-text-secondary hover:text-text-primary"
                                }`}>
                                {label}
                            </button>
                        ))}
                    </div>
                    {manage && !hideSync && <SyncFromRepo id={id} />}
                </div>
            }>
            <QuarantinePolicyControls
                id={id}
                manage={manage}
                change={change}
                pending={mutation.isPending}
            />
            {flowList.length > 0 && (
                <div
                    role="group"
                    aria-label="Filter by flow"
                    className="flex flex-wrap items-center gap-1.5">
                    <button
                        type="button"
                        aria-pressed={selectedFlowId === null}
                        onClick={() => {
                            setSelectedFlowId(null);
                            setSpecPage(0);
                        }}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                            selectedFlowId === null
                                ? "border-primary/50 bg-card-lv2 text-text-primary"
                                : "border-card-lv3/60 bg-card-lv1 text-text-secondary hover:bg-card-lv2 hover:text-text-primary"
                        }`}>
                        <span>All flows</span>
                        <span className="text-text-tertiary tabular-nums">
                            {specs.data?.total ?? 0}
                        </span>
                    </button>
                    {flowList.map((f) => {
                        const active = selectedFlowId === f.flowId;
                        return (
                            <button
                                key={f.flowId}
                                type="button"
                                aria-pressed={active}
                                onClick={() => selectFlow(f.flowId)}
                                className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs font-medium transition-colors ${
                                    active
                                        ? "border-primary/50 bg-card-lv2 text-text-primary"
                                        : "border-card-lv3/60 bg-card-lv1 text-text-secondary hover:bg-card-lv2 hover:text-text-primary"
                                }`}>
                                <span>{f.name}</span>
                                <span className="text-text-tertiary tabular-nums">
                                    {f.health.totalSpecs}
                                </span>
                                {f.health.quarantinedCount > 0 && (
                                    <span
                                        className="text-warning tabular-nums"
                                        title={`${f.health.quarantinedCount} quarantined`}>
                                        · {f.health.quarantinedCount}
                                    </span>
                                )}
                            </button>
                        );
                    })}
                </div>
            )}

            {isLoadingSpecs ? (
                <Skeleton className="h-32 w-full rounded-xl" />
            ) : isErrorSpecs ? (
                <p role="alert" className="text-danger text-sm">
                    Could not load specs.
                </p>
            ) : visibleSpecs.length === 0 ? (
                <RuntimeEmptyState
                    title={
                        !isFiltered
                            ? "No specs tracked yet"
                            : "No matching specs"
                    }>
                    {!isFiltered
                        ? "Specs appear automatically after syncing from the repository or running a Proof Flow."
                        : "Try clearing the flow or status filter."}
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
                            {visibleSpecs.map((s) => (
                                <SpecRow
                                    key={`${s.repositoryId}:${s.spec}`}
                                    id={id}
                                    spec={s}
                                    manage={manage}
                                    flows={flowList}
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
                total={totalSpecs}
                onChange={setSpecPage}
            />
        </RuntimeSection>
    );
}
