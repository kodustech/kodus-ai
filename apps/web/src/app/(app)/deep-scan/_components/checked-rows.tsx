export type CheckedLine = {
    status:
        | "Checked"
        | "Partly checked"
        | "Not checked"
        /** Cloud: the connection has no permission for it. */
        | "Not granted"
        /** Cloud: another scan reads it, this one never does. */
        | "Not in this read";
    text: string;
};

/** One line per thing a scan reads: how much of it, and what was left out. */
export function CheckedRows({
    lines,
}: {
    lines: (readonly [name: string, line: CheckedLine])[];
}) {
    if (!lines.length) return null;
    return (
        <ul
            aria-label="What was checked"
            className="divide-card-lv3/60 border-card-lv3/60 divide-y border-y text-xs">
            {lines.map(([name, { status, text }]) => (
                <li
                    key={name}
                    className="grid gap-x-4 gap-y-0.5 py-2.5 md:grid-cols-[12rem_8rem_minmax(0,1fr)]">
                    <span className="font-medium">{name}</span>
                    <span className="text-text-secondary flex items-center gap-2">
                        <span
                            aria-hidden
                            className={`size-1.5 shrink-0 rounded-full ${status === "Checked" ? "bg-success" : "bg-warning"}`}
                        />
                        {status}
                    </span>
                    <span className="text-text-secondary wrap-anywhere">
                        {text}
                    </span>
                </li>
            ))}
        </ul>
    );
}
