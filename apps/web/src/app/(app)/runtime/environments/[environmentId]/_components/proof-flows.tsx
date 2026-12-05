"use client";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import { useEffect, useState } from "react";
import { useQuery, useQueryClient, useMutation } from "@tanstack/react-query";
import { suiteCatalogRequest } from "@services/runtime/api";
import type {
    ProofSpec,
    ProofFlow,
    SpecEvent,
    CatalogPage,
} from "@libs/runtime/contracts/views/proof-flows";

const size = 25;
function usePage<T>(id: string, path: string, page: number) {
    return useQuery({
        queryKey: ["proof-flows", id, path, page],
        queryFn: () =>
            suiteCatalogRequest<CatalogPage<T>>(
                id,
                path +
                    (path.includes("?") ? "&" : "?") +
                    new URLSearchParams({
                        limit: String(size),
                        offset: String(page * size),
                    }),
            ),
    });
}
function Pages({
    page,
    total,
    set,
}: {
    page: number;
    total: number;
    set: (page: number) => void;
}) {
    return total > size || page > 0 ? (
        <nav className="flex gap-3">
            <Button
                variant="secondary"
                size="md"
                disabled={!page}
                onClick={() => set(page - 1)}
            >
                Previous
            </Button>
            <span>Page {page + 1}</span>
            <Button
                variant="secondary"
                size="md"
                disabled={(page + 1) * size >= total}
                onClick={() => set(page + 1)}
            >
                Next
            </Button>
        </nav>
    ) : null;
}
function History({ id, spec }: { id: string; spec: ProofSpec }) {
    const [page, set] = useState(0);
    const events = usePage<SpecEvent>(
        id,
        "specs/events?" +
            new URLSearchParams({
                repositoryId: spec.repositoryId,
                spec: spec.spec,
            }),
        page,
    );
    return (
        <div>
            {events.isError
                ? "Could not load history"
                : events.isPending
                  ? "Loading history…"
                  : events.data?.total === 0
                    ? "No events recorded"
                    : events.data?.items.map((e) => (
                          <p key={e.eventKey}>
                              {new Date(e.createdAt).toLocaleString()} ·{" "}
                              {e.actor} · {e.fromState} → {e.toState} ·{" "}
                              {e.reason}
                          </p>
                      ))}
            <Pages page={page} total={events.data?.total ?? 0} set={set} />
        </div>
    );
}
type Change = (
    method: "PATCH" | "POST" | "PUT" | "DELETE",
    path: string,
    body: object,
) => void;
function FlowEditor({ flow, change }: { flow?: ProofFlow; change: Change }) {
    return (
        <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                change(
                    flow ? "PATCH" : "POST",
                    flow ? "flows/" + flow.flowId : "flows",
                    {
                        name: data.get("name"),
                        description: data.get("description"),
                        ...(flow ? { version: flow.version } : {}),
                    },
                );
            }}
        >
            <Input
                size="md"
                aria-label="Flow name"
                name="name"
                placeholder="Flow name"
                required
                maxLength={160}
                defaultValue={flow?.name}
            />
            <Input
                size="md"
                aria-label="Description"
                placeholder="Description"
                name="description"
                maxLength={2000}
                defaultValue={flow?.description}
            />
            <Button variant="secondary" size="md">
                {flow ? "Save" : "Create Flow"}
            </Button>
        </form>
    );
}
function AddSpec({ flow, change }: { flow: ProofFlow; change: Change }) {
    return (
        <form
            className="flex flex-wrap gap-2"
            onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget),
                    repositoryId = String(data.get("repositoryId")).trim(),
                    spec = String(data.get("spec")).trim();
                if (
                    !repositoryId ||
                    !spec ||
                    flow.specs.some(
                        (m) =>
                            m.repositoryId === repositoryId && m.spec === spec,
                    )
                )
                    return;
                change("PUT", "flows/" + flow.flowId + "/specs", {
                    version: flow.version,
                    specs: [
                        ...flow.specs.map(
                            ({ repositoryId, spec, mappedSha }) => ({
                                repositoryId,
                                spec,
                                ...(mappedSha ? { mappedSha } : {}),
                            }),
                        ),
                        { repositoryId, spec },
                    ],
                });
            }}
        >
            <Input
                size="md"
                name="repositoryId"
                required
                placeholder="Repository ID"
                aria-label="Repository ID"
            />
            <Input
                size="md"
                name="spec"
                required
                placeholder="Spec path"
                aria-label="Spec path"
            />
            <Button variant="secondary" size="md">
                Assign spec
            </Button>
        </form>
    );
}
function SpecRow({
    id,
    spec,
    manage,
    flows,
    change,
}: {
    id: string;
    spec: ProofSpec;
    manage: boolean;
    flows: ProofFlow[];
    change: Change;
}) {
    const [history, setHistory] = useState(false);
    const [audit, setAudit] = useState(false);
    return (
        <tr className="border-t align-top">
            <td>
                {spec.spec}
                <small className="block">{spec.repositoryId}</small>
            </td>
            <td>
                <span className="rounded border px-2">
                    {spec.state === "active" ? "Active" : "Quarantined"}
                </span>
                <p>{spec.lastStatus ?? "Unobserved"}</p>
                {spec.reason}
                {spec.state === "quarantined" && (
                    <p>{spec.greenStreak} / 3 on main</p>
                )}
            </td>
            <td>
                {spec.flows.map((f) => f.name).join(", ") || "Unmapped"}
                {manage && (
                    <details>
                        <summary>Edit memberships</summary>
                        {flows.map((f) => {
                            const included = f.specs.some(
                                (m) =>
                                    m.spec === spec.spec &&
                                    m.repositoryId === spec.repositoryId,
                            );
                            const members = f.specs
                                .filter(
                                    (m) =>
                                        m.spec !== spec.spec ||
                                        m.repositoryId !== spec.repositoryId,
                                )
                                .map((m) => ({
                                    repositoryId: m.repositoryId,
                                    spec: m.spec,
                                    ...(m.mappedSha
                                        ? { mappedSha: m.mappedSha }
                                        : {}),
                                }));
                            return (
                                <label key={f.flowId} className="block">
                                    <input
                                        type="checkbox"
                                        checked={included}
                                        onChange={() =>
                                            change(
                                                "PUT",
                                                "flows/" + f.flowId + "/specs",
                                                {
                                                    version: f.version,
                                                    specs: included
                                                        ? members
                                                        : [
                                                              ...members,
                                                              {
                                                                  repositoryId:
                                                                      spec.repositoryId,
                                                                  spec: spec.spec,
                                                              },
                                                          ],
                                                },
                                            )
                                        }
                                    />{" "}
                                    {f.name}
                                </label>
                            );
                        })}
                    </details>
                )}
            </td>
            <td>
                <Button
                    variant="secondary"
                    size="md"
                    onClick={() => setHistory(!history)}
                >
                    History
                </Button>
                {history && <History id={id} spec={spec} />}
                {manage && (
                    <>
                        <Button
                            variant="secondary"
                            size="md"
                            className="ml-3"
                            onClick={() => setAudit(!audit)}
                        >
                            {spec.state === "active" ? "Quarantine" : "Release"}
                        </Button>
                        {audit && (
                            <form
                                onSubmit={(e) => {
                                    e.preventDefault();
                                    change("POST", "specs/quarantine", {
                                        spec: spec.spec,
                                        repositoryId: spec.repositoryId,
                                        state:
                                            spec.state === "active"
                                                ? "quarantined"
                                                : "active",
                                        expectedVersion: spec.version,
                                        reason: new FormData(
                                            e.currentTarget,
                                        ).get("reason"),
                                    });
                                    setAudit(false);
                                }}
                            >
                                <Input
                                    size="md"
                                    name="reason"
                                    aria-label="Reason"
                                    placeholder="Reason"
                                    maxLength={500}
                                    required
                                />
                                <Button variant="secondary" size="md">
                                    Confirm
                                </Button>
                            </form>
                        )}
                    </>
                )}
            </td>
        </tr>
    );
}
export function ProofFlows({ id, manage }: { id: string; manage: boolean }) {
    const [fp, setFp] = useState(0),
        [sp, setSp] = useState(0);
    const flows = usePage<ProofFlow>(id, "flows", fp),
        specs = usePage<ProofSpec>(id, "specs", sp);
    const cache = useQueryClient();
    const [refreshStarted, setRefreshStarted] = useState(0);
    useEffect(() => {
        if (!refreshStarted) return;
        const timers = [1000, 3000, 8000, 20000].map((delay) =>
            setTimeout(() => {
                void cache.invalidateQueries({ queryKey: ["proof-flows", id] });
            }, delay),
        );
        return () => timers.forEach(clearTimeout);
    }, [refreshStarted, cache, id]);
    const mutation = useMutation({
        mutationFn: (input: {
            method: Parameters<Change>[0];
            path: string;
            body: object;
        }) => suiteCatalogRequest(id, input.path, input.method, input.body),
        onSuccess: () => {
            setRefreshStarted(Date.now());
            return cache.invalidateQueries({ queryKey: ["proof-flows", id] });
        },
    });
    const change: Change = (method, path, body) =>
        mutation.mutate({
            method,
            path,
            body: { ...body, requestId: crypto.randomUUID() },
        });
    return (
        <section className="space-y-4">
            <h3>Proof Flows</h3>
            {manage && <FlowEditor change={change} />}
            {flows.data?.total === 0 && <p>No Flows yet.</p>}
            {flows.isError && <p role="alert">Could not load Flows.</p>}
            {flows.data?.items.map((f) => (
                <div key={f.flowId} className="border-t py-2">
                    <strong>{f.name}</strong> · {f.health.totalSpecs} specs ·{" "}
                    {f.health.quarantinedCount} quarantined
                    <p>{f.description}</p>
                    {manage && (
                        <details>
                            <summary>Edit Flow</summary>
                            <FlowEditor
                                key={f.version}
                                flow={f}
                                change={change}
                            />
                            <AddSpec flow={f} change={change} />
                            <Button
                                variant="secondary"
                                size="md"
                                onClick={() => {
                                    if (
                                        window.confirm("Delete " + f.name + "?")
                                    )
                                        change("DELETE", "flows/" + f.flowId, {
                                            version: f.version,
                                        });
                                }}
                            >
                                Delete Flow
                            </Button>
                        </details>
                    )}
                </div>
            ))}
            <Pages page={fp} set={setFp} total={flows.data?.total ?? 0} />
            <h3>Specs &amp; Quarantine</h3>
            {specs.data?.total === 0 && <p>No specs recorded.</p>}
            {specs.isError && <p role="alert">Could not load specs.</p>}
            <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                    <thead>
                        <tr>
                            {["Spec", "Health", "Flows", "Actions"].map((t) => (
                                <th key={t}>{t}</th>
                            ))}
                        </tr>
                    </thead>
                    <tbody>
                        {specs.data?.items.map((s) => (
                            <SpecRow
                                key={JSON.stringify([s.repositoryId, s.spec])}
                                id={id}
                                spec={s}
                                manage={manage}
                                flows={flows.data?.items ?? []}
                                change={change}
                            />
                        ))}
                    </tbody>
                </table>
            </div>
            <Pages page={sp} set={setSp} total={specs.data?.total ?? 0} />
            {mutation.isError && (
                <p role="alert">Could not submit the change.</p>
            )}
            {mutation.isSuccess && <p role="status">Change requested.</p>}
        </section>
    );
}
