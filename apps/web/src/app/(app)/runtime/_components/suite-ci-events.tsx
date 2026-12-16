"use client";

import { useState } from "react";
import {
    DEFAULT_SUITE_CI_EVENTS,
    SUITE_CI_EVENTS,
    type SuiteCiEvent,
    type SuiteCiPolicy,
    validSuitePolicy,
} from "@libs/runtime/contracts/suite-ci-events";

const labels: Record<SuiteCiEvent, string> = {
    opened: "PR opened",
    reopened: "PR reopened",
    ready_for_review: "Ready for review",
    synchronize: "New commits pushed",
    approved: "Current commit approved on GitHub",
};

export function SuiteCiEvents({
    github,
    policy,
    events,
    disabled,
    savePatch,
}: {
    github?: boolean;
    policy?: SuiteCiPolicy;
    events?: SuiteCiEvent[];
    disabled: boolean;
    savePatch: (
        patch: { suiteCiEvents?: SuiteCiEvent[]; suiteCiPolicy?: SuiteCiPolicy | null },
        rollback: () => void,
    ) => void;
}) {
    const [selected, setSelected] = useState<SuiteCiEvent[]>(
        events ?? [...DEFAULT_SUITE_CI_EVENTS],
    );
    const [saved, setSaved] = useState(policy);
    const [merge, setMerge] = useState(!!policy?.merge);
    const [paths, setPaths] = useState(policy?.paths?.join("\n") ?? "");
    const [workflow, setWorkflow] = useState(policy?.workflow ?? "");
    const values = paths.split("\n").map((path) => path.trim()).filter(Boolean);
    const nextPolicy: SuiteCiPolicy = {
        ...(merge ? { merge: true } : {}),
        ...(workflow.trim() ? { workflow: workflow.trim() } : {}),
        ...(values.length ? { paths: values } : {}),
    };
    const valid = validSuitePolicy(nextPolicy);
    const dirty = !!saved?.merge !== merge || (saved?.workflow ?? "") !== workflow.trim() ||
        (saved?.paths ?? []).join("\n") !== values.join("\n");
    function savePolicy() {
        if (!valid || disabled || !dirty) return;
        setSaved(nextPolicy);
        savePatch({ suiteCiPolicy: Object.keys(nextPolicy).length ? nextPolicy : null }, () => setSaved(saved));
    }

    function toggle(event: SuiteCiEvent) {
        const next = SUITE_CI_EVENTS.filter((item) =>
            (github !== false || item !== "approved") &&
            (item === event ? !selected.includes(item) : selected.includes(item)),
        );
        if (disabled || !next.length) return;
        setSelected(next);
        savePatch({ suiteCiEvents: next }, () => setSelected(selected));
    }

    return (
        <fieldset disabled={disabled} className="flex flex-col gap-2 py-3">
            <legend className="text-sm font-medium">
                Run on any of these events
            </legend>
            {SUITE_CI_EVENTS.map((event) => (
                <label key={event} className="flex items-center gap-2 text-sm">
                    <input
                        type="checkbox"
                        checked={selected.includes(event)}
                        disabled={
                            (event === "approved" && github === false && !selected.includes(event)) ||
                            (selected.length === 1 && selected.includes(event))
                        }
                        onChange={() => toggle(event)}
                    />
                    {labels[event]}
                </label>
            ))}
            <p className="text-text-secondary text-xs">
                {github === false ? "Approval and merge checks require GitHub." : "Choose at least one. To wait for approval, select only approval."}{" "}
                Drafts are skipped.
            </p>
            <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={merge} disabled={github === false && !merge} onChange={(event) => setMerge(event.target.checked)} />
                Test the GitHub merge commit
            </label>
            <p className="text-text-secondary text-xs">Skip the run if GitHub cannot merge the PR. Results still appear on the PR head.</p>
            <label className="flex flex-col gap-1 text-sm">
                Read pull request paths from a workflow on the base branch
                <input className="rounded border bg-transparent p-2" placeholder=".github/workflows/e2e.yml" value={workflow} onChange={(event) => setWorkflow(event.target.value)} />
            </label>
            <label className="flex flex-col gap-1 text-sm">
                Or enter included paths, one per line
                <textarea className="rounded border bg-transparent p-2" placeholder="dashboard/**" value={paths} onChange={(event) => setPaths(event.target.value)} />
            </label>
            <p className="text-text-secondary text-xs">Leave both empty to run for all files. An unreadable workflow or incomplete diff runs the suite.</p>
            {!valid && <p role="alert">Use one workflow or a list of exact paths, filename patterns like src/*.ts, or directories ending in /**.</p>}
            <button type="button" className="self-start rounded border px-3 py-1 text-sm disabled:opacity-50" disabled={!dirty || !valid} onClick={savePolicy}>Apply paths and checkout</button>
        </fieldset>
    );
}
