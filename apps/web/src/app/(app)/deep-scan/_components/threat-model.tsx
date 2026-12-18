"use client";

import { useState } from "react";
import { Badge } from "@components/ui/badge";
import { Button } from "@components/ui/button";
import { Input } from "@components/ui/input";
import {
    useThreatModel,
    type TeamMark,
    type ThreatArea,
} from "@services/security-scans/threat-model";
import type { SecurityScan } from "@services/security-scans/types";

const exposures = {
    public: "Reachable from the internet",
    internal: "Internal only",
    unknown: "Not sure",
} as const;
const assets = {
    credentials: "Credentials",
    payment: "Payment",
    personal: "Personal data",
    health: "Health",
    secrets: "Secrets or keys",
    business: "Business-critical",
} as const;
const criticalities = { high: "High", medium: "Medium", low: "Low" } as const;
const classNames: Record<string, string> = {
    authz: "access control",
    injection: "injection",
    ssrf: "SSRF",
    data_exposure: "data exposure",
    secret_identity: "secrets and identity",
    misconfiguration: "misconfiguration",
    resource_exhaustion: "resource exhaustion",
};

/** What the team says about an area, in words. */
export function markSummary(team: TeamMark) {
    return [
        team.exposure && exposures[team.exposure],
        ...(team.assets ?? []).map((a) => assets[a]),
        team.criticality && criticalities[team.criticality] + " criticality",
    ]
        .filter(Boolean)
        .join(" · ");
}

/**
 * The repository's threat model: what the last scan's map saw (entry
 * points, auth checks, dangerous operations) and the team's marks. A mark
 * makes scans look at the area first and tells the auditors about it.
 */
export function ThreatModel({ scan }: { scan?: SecurityScan }) {
    const { areas, loading, failed, mark } = useThreatModel(
        scan?.teamId,
        scan?.repository?.id,
    );
    const [adding, setAdding] = useState(false);
    if (!scan)
        return (
            <p className="text-text-secondary text-sm">
                Pick a scanned repository to see its threat model.
            </p>
        );
    if (loading) return <p role="status">Loading the threat model…</p>;
    if (failed) return <p role="alert">Could not load the threat model.</p>;
    const unmarkedSeen = areas.filter((a) => !a.team && a.seen);
    return (
        <section aria-label="Threat model" className="space-y-4 text-sm">
            <header className="space-y-1">
                <h3 className="font-medium">
                    Threat model of {scan.repository?.name ?? "this repository"}
                </h3>
                <p className="text-text-secondary text-xs">
                    Where outside input enters the code and what it can reach,
                    as the last scan mapped it. Mark what matters to you: scans
                    read those areas first and the auditors take your marks into
                    account. A mark never lowers a finding’s severity or hides
                    one; to stop acting on a finding, accept the risk with a
                    review date.
                </p>
            </header>
            {mark && !adding && (
                <Button
                    size="xs"
                    variant="helper"
                    onClick={() => setAdding(true)}>
                    Mark a file or folder
                </Button>
            )}
            {mark && adding && (
                <MarkForm
                    onCancel={() => setAdding(false)}
                    onSave={async (path, marks) => {
                        const ok = await mark(path, marks);
                        if (ok) setAdding(false);
                        return ok;
                    }}
                />
            )}
            {!areas.length && (
                <p className="text-text-secondary">
                    No areas yet: run a deep scan with Code to map this
                    repository.
                </p>
            )}
            <ul className="divide-y rounded-lg border">
                {areas.map((area) => (
                    <AreaRow key={area.path} area={area} mark={mark} />
                ))}
            </ul>
            {unmarkedSeen.length > 0 && (
                <p className="text-text-secondary text-xs">
                    {unmarkedSeen.length} mapped{" "}
                    {unmarkedSeen.length === 1 ? "area has" : "areas have"} no
                    mark yet.
                </p>
            )}
        </section>
    );
}

function AreaRow({
    area,
    mark,
}: {
    area: ThreatArea;
    mark?: (path: string, marks?: TeamMark) => Promise<boolean>;
}) {
    const [editing, setEditing] = useState(false);
    const seen = area.seen;
    return (
        <li className="space-y-1 px-3 py-2">
            <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 break-all">{area.path}</code>
                {area.team && (
                    <Badge variant="helper">Marked by the team</Badge>
                )}
                {seen && <Badge variant="helper">Mapped by the scan</Badge>}
                {area.notSeen && (
                    <Badge variant="helper">Not seen in the last scan</Badge>
                )}
                {mark && !editing && (
                    <Button
                        size="xs"
                        variant="cancel"
                        onClick={() => setEditing(true)}>
                        {area.team ? "Change" : "Mark"}
                    </Button>
                )}
                {mark && area.team && !editing && (
                    <Button
                        size="xs"
                        variant="cancel"
                        onClick={() => mark(area.path)}>
                        Clear
                    </Button>
                )}
            </div>
            {seen && (
                <p className="text-text-secondary text-xs">
                    {seen.entryPoints} entry{" "}
                    {seen.entryPoints === 1 ? "point" : "points"} ·{" "}
                    {seen.authChecks} auth{" "}
                    {seen.authChecks === 1 ? "check" : "checks"} · {seen.sinks}{" "}
                    dangerous {seen.sinks === 1 ? "operation" : "operations"}
                    {seen.classes.length
                        ? " · " +
                          seen.classes.map((c) => classNames[c] ?? c).join(", ")
                        : ""}
                    {seen.frameworks.length
                        ? " · " + seen.frameworks.join(", ")
                        : ""}
                    {seen.entryPoints > 0 && seen.authChecks === 0
                        ? " · no auth check seen in this file"
                        : ""}
                </p>
            )}
            {area.team && (
                <p className="text-xs">
                    {markSummary(area.team)}
                    {area.team.note ? " — " + area.team.note : ""}
                </p>
            )}
            {mark && editing && (
                <MarkForm
                    path={area.path}
                    initial={area.team}
                    onCancel={() => setEditing(false)}
                    onSave={async (path, marks) => {
                        const ok = await mark(path, marks);
                        if (ok) setEditing(false);
                        return ok;
                    }}
                />
            )}
        </li>
    );
}

function MarkForm({
    path: fixedPath,
    initial,
    onSave,
    onCancel,
}: {
    path?: string;
    initial?: TeamMark;
    onSave: (path: string, marks: TeamMark) => Promise<boolean>;
    onCancel: () => void;
}) {
    const [path, setPath] = useState(fixedPath ?? "");
    const [exposure, setExposure] = useState(initial?.exposure ?? "");
    const [criticality, setCriticality] = useState(initial?.criticality ?? "");
    const [chosen, setChosen] = useState<string[]>(initial?.assets ?? []);
    const [note, setNote] = useState(initial?.note ?? "");
    const [error, setError] = useState(false);
    const marks: TeamMark = {
        ...(exposure ? { exposure: exposure as TeamMark["exposure"] } : {}),
        ...(criticality
            ? { criticality: criticality as TeamMark["criticality"] }
            : {}),
        ...(chosen.length ? { assets: chosen as TeamMark["assets"] } : {}),
        ...(note.trim() ? { note: note.trim() } : {}),
    };
    const any = !!(exposure || criticality || chosen.length);
    const selectClass =
        "border-card-lv3 bg-card-lv2 text-text-primary h-8 rounded-lg border px-2 text-xs";
    return (
        <form
            className="bg-card-lv2 space-y-2 rounded-lg p-3"
            onSubmit={async (e) => {
                e.preventDefault();
                setError(!(await onSave(path.trim(), marks)));
            }}>
            {fixedPath === undefined && (
                <Input
                    autoFocus
                    aria-label="File or folder"
                    placeholder="src/payments/ (a folder ends with /)"
                    maxLength={200}
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                />
            )}
            <div className="flex flex-wrap gap-2">
                <select
                    aria-label="Exposure"
                    value={exposure}
                    onChange={(e) => setExposure(e.target.value)}
                    className={selectClass}>
                    <option value="">Exposure…</option>
                    {Object.entries(exposures).map(([k, v]) => (
                        <option key={k} value={k}>
                            {v}
                        </option>
                    ))}
                </select>
                <select
                    aria-label="Criticality"
                    value={criticality}
                    onChange={(e) => setCriticality(e.target.value)}
                    className={selectClass}>
                    <option value="">Criticality…</option>
                    {Object.entries(criticalities).map(([k, v]) => (
                        <option key={k} value={k}>
                            {v}
                        </option>
                    ))}
                </select>
            </div>
            <fieldset className="flex flex-wrap gap-3 text-xs">
                <legend className="text-text-secondary mb-1">
                    Data it handles
                </legend>
                {Object.entries(assets).map(([k, v]) => (
                    <label key={k} className="inline-flex items-center gap-1">
                        <input
                            type="checkbox"
                            checked={chosen.includes(k)}
                            onChange={(e) =>
                                setChosen(
                                    e.target.checked
                                        ? [...chosen, k]
                                        : chosen.filter((c) => c !== k),
                                )
                            }
                        />
                        {v}
                    </label>
                ))}
            </fieldset>
            <Input
                aria-label="Note for your team"
                placeholder="Note for your team (not sent to the AI). No secrets or customer data."
                maxLength={300}
                value={note}
                onChange={(e) => setNote(e.target.value)}
            />
            {error && (
                <p role="alert" className="text-danger text-xs">
                    Could not save. Use a path of this repository, without ..
                </p>
            )}
            <div className="flex gap-2">
                <Button
                    size="xs"
                    variant="primary"
                    type="submit"
                    disabled={!path.trim() || !any}>
                    Save
                </Button>
                <Button
                    size="xs"
                    variant="cancel"
                    type="button"
                    onClick={onCancel}>
                    Cancel
                </Button>
            </div>
        </form>
    );
}
