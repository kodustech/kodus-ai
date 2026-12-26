"use client";

import { useEffect, useRef, useState } from "react";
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
import {
    useThreatModel,
    type TeamMark,
    type ThreatArea,
} from "@services/security-scans/threat-model";
import type { SecurityScan } from "@services/security-scans/types";

import type { RepositoryOption } from "./repository-combobox";

const exposures = {
    public: "Public",
    internal: "Internal use",
    unknown: "Not sure",
} as const;
const assets = {
    credentials: "Logins and passwords",
    payment: "Payment data",
    personal: "Personal data",
    health: "Health data",
    secrets: "Secrets or keys",
    business: "Business-critical operations",
} as const;
const criticalities = { high: "High", medium: "Medium", low: "Low" } as const;

type Mark = (path: string, marks?: TeamMark) => Promise<boolean>;

/** The data an area handles, who reaches it and how much it matters. */
export function areaSummary(mark: TeamMark) {
    return [
        ...(mark.assets ?? []).map((a) => assets[a]),
        mark.exposure &&
            mark.exposure !== "unknown" &&
            exposures[mark.exposure],
        mark.criticality && criticalities[mark.criticality] + " importance",
    ]
        .filter(Boolean)
        .join(" · ");
}

/**
 * What Kodus understood about a repository: its sensitive areas, filled in
 * by each scan with Code. Nothing here is required; the team corrects what
 * is wrong, and its version wins over later scans.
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
                title="What Kodus understood about your code"
                description="Pick a repository to see its sensitive areas and correct what is wrong.">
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
                title="What Kodus understood about your code"
                description="A deep scan with Code fills this in: the sensitive areas, who can reach them and the data they handle."
            />
        );
    const shown = areas.filter((a) => !a.team?.removed);
    const removed = areas.filter((a) => a.team?.removed);
    return (
        <SettingsGroup
            aria-label="What Kodus understood about this repository"
            title="What Kodus understood about this repository"
            description="Each deep scan with Code fills this in and reads the exposed and sensitive areas first. Edit what is wrong: scans keep your version."
            action={
                mark &&
                !adding && (
                    <Button
                        size="sm"
                        variant="helper"
                        onClick={() => setAdding(true)}>
                        Add an area
                    </Button>
                )
            }>
            {loading && (
                <div
                    role="status"
                    aria-label="Loading the areas"
                    className="p-5 sm:px-6">
                    <Skeleton className="h-14 rounded-xl" />
                </div>
            )}
            {failed && (
                <ErrorCard
                    role="alert"
                    message="We couldn’t load the areas of this repository."
                />
            )}
            {mark && adding && (
                <div className="p-5 text-sm sm:px-6">
                    <MarkForm onCancel={() => setAdding(false)} onSave={mark} />
                </div>
            )}
            {!loading && !failed && !areas.length && !adding && (
                <div className="flex flex-col gap-1 px-5 py-4 text-sm sm:px-6">
                    <p className="font-medium">Nothing here yet</p>
                    <p className="text-text-secondary">
                        The next deep scan with Code fills this in.
                    </p>
                </div>
            )}
            {areas.length > 0 && (
                <ul className="divide-card-lv3/60 divide-y text-sm">
                    {shown.map((area) => (
                        <AreaRow key={area.path} area={area} mark={mark} />
                    ))}
                    {removed.map((area) => (
                        <li
                            key={area.path}
                            className="text-text-secondary flex flex-wrap items-center gap-2 px-5 py-3 sm:px-6">
                            <p className="min-w-0 flex-1 text-xs">
                                <code className="break-all">{area.path}</code>{" "}
                                removed by your team
                            </p>
                            {mark && (
                                <Button
                                    size="sm"
                                    variant="cancel"
                                    aria-label={`Restore ${area.path}`}
                                    onClick={() => mark(area.path)}>
                                    Restore
                                </Button>
                            )}
                        </li>
                    ))}
                </ul>
            )}
        </SettingsGroup>
    );
}

function AreaRow({ area, mark }: { area: ThreatArea; mark?: Mark }) {
    const [editing, setEditing] = useState(false);
    // The team's version is the whole answer, never mixed with ours.
    const says: TeamMark = area.team ?? {
        exposure: area.kodus?.exposure,
        assets: area.kodus?.assets,
    };
    const why = area.team ? area.team.note : area.kodus?.reason;
    return (
        <li className="flex flex-col gap-2 px-5 py-3 sm:px-6">
            <div className="flex items-start gap-3">
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                    <code className="break-all">{area.path}</code>
                    <p>{areaSummary(says) || "Nothing sensitive"}</p>
                    {(why || area.team) && (
                        <p className="text-text-secondary text-xs break-words">
                            {[why, area.team && "Edited by your team"]
                                .filter(Boolean)
                                .join(" · ")}
                        </p>
                    )}
                </div>
                {mark && !editing && (
                    <Button
                        size="sm"
                        variant="cancel"
                        aria-label={`Edit ${area.path}`}
                        onClick={() => setEditing(true)}>
                        Edit
                    </Button>
                )}
            </div>
            {mark && editing && (
                <MarkForm
                    path={area.path}
                    initial={says}
                    onCancel={() => setEditing(false)}
                    onSave={mark}
                    onRemove={() =>
                        // One only the team wrote is deleted; one Kodus
                        // found is remembered, so no scan brings it back.
                        area.kodus
                            ? mark(area.path, { removed: true })
                            : mark(area.path)
                    }
                    onReset={
                        area.team && area.kodus
                            ? () => mark(area.path)
                            : undefined
                    }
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
    onRemove,
    onReset,
}: {
    path?: string;
    initial?: TeamMark;
    onSave: (path: string, marks: TeamMark) => Promise<boolean>;
    /** Closes the form: cancelled, or saved. */
    onCancel: () => void;
    onRemove?: () => Promise<boolean>;
    /** Back to what Kodus understood. */
    onReset?: () => Promise<boolean>;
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
    const answers = JSON.stringify([path, marks]);
    const shown = useRef<string | undefined>(undefined);
    useEffect(() => {
        shown.current = answers;
        return () => {
            shown.current = undefined;
        };
    }, [answers]);
    /** Closes on a yes, unless the form was edited or closed meanwhile. */
    const finish = async (saved: Promise<boolean>) => {
        const ok = await saved;
        setError(!ok);
        if (ok && shown.current === answers) onCancel();
    };
    return (
        <form
            className="bg-card-lv2 space-y-2 rounded-lg p-3"
            onSubmit={(e) => {
                e.preventDefault();
                void finish(onSave(path.trim(), marks));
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
                    label="Who can reach it"
                    placeholder="Who can reach it"
                    value={exposure}
                    onChange={setExposure}
                    options={exposures}
                />
                <Choice
                    label="Importance"
                    placeholder="Importance"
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
                    Could not save. Check the path and try again.
                </p>
            )}
            <div className="flex flex-wrap gap-2">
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
                {onReset && (
                    <Button
                        size="xs"
                        variant="cancel"
                        type="button"
                        onClick={() => void finish(onReset())}>
                        Use Kodus’s version
                    </Button>
                )}
                {onRemove && (
                    <Button
                        size="xs"
                        variant="cancel"
                        type="button"
                        onClick={() => void finish(onRemove())}>
                        Remove area
                    </Button>
                )}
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
