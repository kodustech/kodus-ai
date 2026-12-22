"use client";

import { useState } from "react";
import { SettingsGroup } from "@components/system/settings-group";
import { Button } from "@components/ui/button";
import { Checkbox } from "@components/ui/checkbox";
import { ErrorCard } from "@components/ui/error-card";
import { Input } from "@components/ui/input";
import {
    Select,
    SelectContent,
    SelectItem,
    SelectTrigger,
    SelectValue,
} from "@components/ui/select";
import { Skeleton } from "@components/ui/skeleton";
import { classQuestion } from "@libs/security-scan/domain/class-words";
import {
    useThreatModel,
    type TeamMark,
    type ThreatArea,
} from "@services/security-scans/threat-model";
import type { SecurityScan } from "@services/security-scans/types";

import type { RepositoryOption } from "./repository-combobox";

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
export function ThreatModel({
    scan,
    repositories = [],
    onPick,
}: {
    scan?: SecurityScan;
    /** With no repository picked yet: the ones to pick from. */
    repositories?: RepositoryOption[];
    onPick?: (repository: string) => void;
}) {
    const { areas, loading, failed, mark } = useThreatModel(
        scan?.teamId,
        scan?.repository?.id,
    );
    const [adding, setAdding] = useState(false);
    if (!scan)
        return repositories.length && onPick ? (
            <SettingsGroup
                title="Threat model"
                description="Pick a repository to say which of its files matter most.">
                <ul className="divide-card-lv3/60 divide-y text-sm">
                    {repositories.map((repository) => (
                        <li key={repository.id}>
                            <button
                                type="button"
                                className="hover:bg-card-lv2 focus-visible:ring-ring min-h-11 w-full px-5 py-3 text-left break-all focus-visible:ring-2 focus-visible:ring-inset sm:px-6"
                                onClick={() => onPick(repository.id)}>
                                {repository.fullName}
                            </button>
                        </li>
                    ))}
                </ul>
            </SettingsGroup>
        ) : (
            <SettingsGroup
                title="Threat model"
                description="Run a deep scan with Code to see the files that take outside input, and mark the ones that matter most."
            />
        );
    return (
        <SettingsGroup
            aria-label="Threat model"
            title="Threat model"
            description="Marked files are read first in the next scan. A mark never hides an issue or lowers its severity."
            action={
                mark &&
                !adding && (
                    <Button
                        size="sm"
                        variant="helper"
                        onClick={() => setAdding(true)}>
                        Mark an area
                    </Button>
                )
            }>
            {loading && (
                <div
                    role="status"
                    aria-label="Loading the threat model"
                    className="p-5 sm:px-6">
                    <Skeleton className="h-14 rounded-xl" />
                </div>
            )}
            {failed && (
                <ErrorCard
                    role="alert"
                    message="We couldn’t load the threat model."
                />
            )}
            {mark && adding && (
                <div className="p-5 text-sm sm:px-6">
                    <MarkForm
                        onCancel={() => setAdding(false)}
                        onSave={async (path, marks) => {
                            const ok = await mark(path, marks);
                            if (ok) setAdding(false);
                            return ok;
                        }}
                    />
                </div>
            )}
            {!loading && !failed && !areas.length && !adding && (
                <div className="flex flex-col gap-1 px-5 py-4 text-sm sm:px-6">
                    <p className="font-medium">Nothing mapped yet</p>
                    <p className="text-text-secondary">
                        Files that take outside input show up here after a deep
                        scan with Code.
                    </p>
                </div>
            )}
            {areas.length > 0 && (
                <ul className="divide-card-lv3/60 divide-y text-sm">
                    {areas.map((area) => (
                        <AreaRow key={area.path} area={area} mark={mark} />
                    ))}
                </ul>
            )}
        </SettingsGroup>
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
    // What the map counted; a count of nothing is left out.
    const counted = (n: number, one: string, many: string) =>
        n > 0 && `${n} ${n === 1 ? one : many}`;
    const facts = [
        ...(seen
            ? [
                  counted(seen.entryPoints, "entry point", "entry points"),
                  counted(seen.authChecks, "access check", "access checks"),
                  seen.entryPoints > 0 &&
                      seen.authChecks === 0 &&
                      "no access check seen in this file",
                  counted(
                      seen.sinks,
                      "dangerous operation",
                      "dangerous operations",
                  ),
                  // Questions to check, never a claim: this is the map, not a finding.
                  seen.classes.length > 0 &&
                      "to check: " +
                          seen.classes
                              .map((c) => {
                                  const q = classQuestion(c);
                                  return q[0].toUpperCase() + q.slice(1) + "?";
                              })
                              .join(" "),
                  ...seen.frameworks,
              ]
            : []),
        area.notSeen && "not seen in the last scan",
    ].filter(Boolean);
    return (
        <li className="flex flex-col gap-1 px-5 py-3 sm:px-6">
            <div className="flex flex-wrap items-center gap-2">
                <code className="min-w-0 flex-1 break-all">{area.path}</code>
                {mark && !editing && (
                    <Button
                        size="sm"
                        variant="cancel"
                        aria-label={`${area.team ? "Change the mark on" : "Mark"} ${area.path}`}
                        onClick={() => setEditing(true)}>
                        {area.team ? "Change" : "Mark"}
                    </Button>
                )}
                {mark && area.team && !editing && (
                    <Button
                        size="sm"
                        variant="cancel"
                        aria-label={`Clear the mark on ${area.path}`}
                        onClick={() => mark(area.path)}>
                        Clear
                    </Button>
                )}
            </div>
            {facts.length > 0 && (
                <p className="text-text-secondary text-xs">
                    {facts.join(" · ")}
                </p>
            )}
            {area.team && (
                <p className="text-xs">
                    Marked by your team: {markSummary(area.team)}
                    {area.team.note ? `. ${area.team.note}` : ""}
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
                    placeholder="File or folder, e.g. src/payments/"
                    maxLength={200}
                    value={path}
                    onChange={(e) => setPath(e.target.value)}
                />
            )}
            <div className="flex flex-wrap gap-2">
                <Choice
                    label="Exposure"
                    placeholder="Exposure"
                    value={exposure}
                    onChange={setExposure}
                    options={exposures}
                />
                <Choice
                    label="Criticality"
                    placeholder="Criticality"
                    value={criticality}
                    onChange={setCriticality}
                    options={criticalities}
                />
            </div>
            <fieldset className="flex flex-wrap gap-3 text-xs">
                <legend className="text-text-secondary mb-1">
                    Data it handles
                </legend>
                {Object.entries(assets).map(([k, v]) => (
                    <label
                        key={k}
                        className="inline-flex cursor-pointer items-center gap-1.5">
                        <Checkbox
                            size="icon-xs"
                            checked={chosen.includes(k)}
                            onCheckedChange={(on) =>
                                setChosen(
                                    on === true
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
                placeholder="Note for your team (optional, never sent to the AI)"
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

const NOT_SET = "none";

/** One of a fixed list, or none: the design system's select. */
function Choice({
    label,
    placeholder,
    value,
    onChange,
    options,
}: {
    label: string;
    placeholder: string;
    value: string;
    onChange: (value: string) => void;
    options: Record<string, string>;
}) {
    return (
        <Select
            value={value || undefined}
            onValueChange={(v) => onChange(v === NOT_SET ? "" : v)}>
            <SelectTrigger
                size="sm"
                aria-label={label}
                className="inline-flex w-auto gap-1.5 px-3 whitespace-nowrap">
                <SelectValue placeholder={placeholder} />
            </SelectTrigger>
            <SelectContent>
                {Object.entries(options).map(([k, v]) => (
                    <SelectItem key={k} value={k}>
                        {v}
                    </SelectItem>
                ))}
                {value && <SelectItem value={NOT_SET}>Not set</SelectItem>}
            </SelectContent>
        </Select>
    );
}
