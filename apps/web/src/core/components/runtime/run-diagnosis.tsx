import type { RunDiagnosis } from "@libs/runtime/run/run-diagnosis";
import { formatDurationMs } from "@services/runtime/format";

// The top of a finished Run's page: the verdict, why it ended that way, how to
// fix it and where the time went. Words come from the diagnosis; nothing here
// decides anything.

const PHASES: Array<{
    key: keyof RunDiagnosis["phases"];
    label: string;
    color: string;
}> = [
    { key: "queueMs", label: "Queue", color: "bg-card-lv3" },
    { key: "hostBootMs", label: "Host boot", color: "bg-secondary-light" },
    {
        key: "buildMs",
        label: "Environment build",
        color: "bg-secondary-light/55",
    },
    { key: "proofMs", label: "Proof", color: "bg-tertiary-light" },
];

export const RunDiagnosisCard = ({ diagnosis }: { diagnosis: RunDiagnosis }) => {
    const parts = PHASES.flatMap((p) => {
        const ms = diagnosis.phases[p.key];
        return ms !== undefined && ms > 0 ? [{ ...p, ms }] : [];
    });
    const total = parts.reduce((s, p) => s + p.ms, 0);
    return (
        <section
            aria-label="Why this Run ended this way"
            className="border-card-lv3 bg-card-lv1 flex flex-col gap-3 rounded-lg border px-5 py-4">
            <h2 className="text-text-primary text-base font-semibold">
                {diagnosis.verdict}
            </h2>
            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
                <dt className="text-text-tertiary">Why</dt>
                <dd className="text-text-primary">{diagnosis.causeText}</dd>
                <dt className="text-text-tertiary">How to fix</dt>
                <dd className="text-text-primary">{diagnosis.fix}</dd>
            </dl>
            {parts.length > 0 && (
                <div className="flex flex-col gap-1.5">
                    <div
                        role="img"
                        aria-label={parts
                            .map((p) => `${p.label} ${formatDurationMs(p.ms)}`)
                            .join(", ")}
                        className="flex h-2 w-full overflow-hidden rounded-full">
                        {parts.map((p) => (
                            <span
                                key={p.key}
                                className={p.color}
                                style={{ width: `${(p.ms / total) * 100}%` }}
                            />
                        ))}
                    </div>
                    <ul className="text-text-secondary flex flex-wrap gap-x-4 text-xs">
                        {parts.map((p) => (
                            <li key={p.key}>
                                {p.label}{" "}
                                <span className="font-mono tabular-nums">
                                    {formatDurationMs(p.ms)}
                                </span>
                            </li>
                        ))}
                    </ul>
                </div>
            )}
            {diagnosis.notes.length > 0 && (
                <ul className="text-text-secondary flex flex-col gap-1 text-sm">
                    {diagnosis.notes.map((n) => (
                        <li key={n.code}>
                            <span className="text-warning" aria-hidden>
                                ⚠{" "}
                            </span>
                            {n.cause}. {n.fix}
                        </li>
                    ))}
                </ul>
            )}
        </section>
    );
};
