"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { comparisonSideLabel } from "@services/runtime/model/base-version";
import {
    stepAt,
    type BrowserEvidenceView,
    type BrowserStepChip,
    type StepOutcome,
} from "@services/runtime/model/browser-evidence";
import {
    CheckIcon,
    ChevronLeftIcon,
    ChevronRightIcon,
    MaximizeIcon,
    PauseIcon,
    PlayIcon,
    RepeatIcon,
    XIcon,
} from "lucide-react";
import { cn } from "src/core/utils/components";

import { EvidenceVideo } from "./evidence-media";

// The recordings of a browser probe as one player (Devin-like): the video with
// the step it is at as a caption, the steps beside it following the video, and
// a timeline cut in one chapter per step, coloured by what the step did on
// main and on this PR. Every position comes from the steps' own times on the
// recording (VideoSide.marks); nothing is read from the video's pixels.

type Side = "base" | "pr";
type Show = Side | "both";

const RATES = [1, 1.5, 2] as const;

export const formatClock = (seconds: number) => {
    const s = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};

/** A step's start in the recording, or a dash when the recording has no mark for it: never a made-up 0:00. */
export const clockOf = (at: number | undefined) =>
    at === undefined ? "–" : formatClock(at);

/** The chapters of the side that leads: each step from its start to the next one's (the last to the recording's end). */
export const chaptersOf = (
    marks: BrowserEvidenceView["video"]["pr"]["marks"],
    duration: number,
) =>
    marks.map((m, i) => {
        const next = marks[i + 1]?.at;
        const end = next ?? Math.max(m.end, duration || m.end);
        return { index: m.index, at: m.at, end: Math.max(end, m.at) };
    });

const OutcomeMark = ({ outcome }: { outcome: StepOutcome }) =>
    outcome === "passed" ? (
        <CheckIcon aria-hidden className="text-success size-3.5" />
    ) : outcome === "failed" ? (
        <XIcon aria-hidden className="text-danger size-3.5" />
    ) : (
        <span
            aria-hidden
            className="text-text-tertiary size-3.5 text-center text-xs">
            –
        </span>
    );

const stepTone = (c: BrowserStepChip) =>
    c.differs
        ? "bg-danger/70"
        : c.pr === "passed"
          ? "bg-success/70"
          : "bg-card-lv3";

const captionOf = (c: BrowserStepChip, baseLabel: string) =>
    c.differs
        ? `Differs: ${comparisonSideLabel("base", baseLabel)} ${c.base === "passed" ? "passed" : c.base}, this PR ${c.pr === "passed" ? "passed" : (c.why ?? c.pr)}`
        : c.pr === "passed"
          ? "Same on both"
          : `${c.pr} on both`;

export const ProofPlayer = ({
    runId,
    view,
    current,
    onStep,
    baseLabel,
    startAt,
}: {
    runId: string;
    view: BrowserEvidenceView;
    current: number;
    onStep: (i: number) => void;
    baseLabel: string;
    /** The step both recordings open at (a link to it, `?step=`). */
    startAt?: number;
}) => {
    const both = view.video.base.available && view.video.pr.available;
    const [show, setShow] = useState<Show>(
        both ? "both" : view.video.pr.available ? "pr" : "base",
    );
    const lead: Side = show === "base" ? "base" : "pr";
    const baseRef = useRef<HTMLVideoElement>(null);
    const prRef = useRef<HTMLVideoElement>(null);
    const videoOf = (side: Side) => (side === "base" ? baseRef : prRef).current;
    const box = useRef<HTMLElement>(null);
    const list = useRef<HTMLOListElement>(null);
    const [playing, setPlaying] = useState(false);
    const [time, setTime] = useState(0);
    // Each recording's own length: the one shown sizes the chapters, whichever view mounted it.
    const [lengths, setLengths] = useState<Record<Side, number>>({
        base: 0,
        pr: 0,
    });
    // The recording the clock follows: the PR's, and side by side main's once the PR's ended (the usual crash: it stops first).
    const [follow, setFollow] = useState<Side>(lead);
    const clock: Side = show === "both" ? follow : lead;
    const duration = lengths[clock];
    const [loop, setLoop] = useState(false);
    const [rate, setRate] = useState<(typeof RATES)[number]>(1);
    const chapters = chaptersOf(view.video[clock].marks, duration);
    const chip = view.chips.find((c) => c.index === current);

    const videos = () =>
        (["base", "pr"] as const)
            .filter((s) => show === "both" || show === s)
            .map((s) => [s, videoOf(s)] as const)
            .filter((e): e is readonly [Side, HTMLVideoElement] => !!e[1]);

    const seekTo = useCallback(
        (index: number) => {
            for (const side of ["base", "pr"] as const) {
                const mark = view.video[side].marks.find(
                    (m) => m.index === index,
                );
                const v = (side === "base" ? baseRef : prRef).current;
                if (v && mark) v.currentTime = mark.at;
            }
            // A recording that had ended stays paused on the new step: while playing, both go on from it together.
            if (playing)
                for (const side of ["base", "pr"] as const) {
                    const v = (side === "base" ? baseRef : prRef).current;
                    if (v && (show === "both" || show === side))
                        v.play().catch(() => undefined);
                }
            onStep(index);
        },
        [view, onStep, playing, show],
    );

    // Only on arrival: later steps are the viewer's. A ref, not seekTo's identity, which changes on every Play, Pause and view switch.
    const appliedStart = useRef(false);
    useEffect(() => {
        if (appliedStart.current || startAt === undefined) return;
        appliedStart.current = true;
        seekTo(startAt);
    }, [startAt, seekTo]);

    useEffect(() => {
        list.current
            ?.querySelector<HTMLElement>(`[data-step="${current}"]`)
            ?.scrollIntoView?.({ block: "nearest" });
    }, [current]);

    const play = (on: boolean) => {
        // A recording that ended would restart alone from 0:00: both start again together from the first step.
        if (on && videos().some(([, v]) => v.ended) && chapters[0])
            seekTo(chapters[0].index);
        for (const [, v] of videos()) {
            if (on) v.play().catch(() => undefined);
            else v.pause();
        }
        setPlaying(on);
    };
    const step = (delta: number) => {
        const i = chapters.findIndex((c) => c.index === current);
        const next =
            chapters[Math.min(chapters.length - 1, Math.max(0, i + delta))];
        if (next) seekTo(next.index);
    };
    const onTime = (side: Side, v: HTMLVideoElement) => {
        // Side by side, the other recording drives once the PR's has ended, so the clock and the steps keep up with it.
        const other: Side = lead === "pr" ? "base" : "pr";
        const driver =
            show === "both" && videoOf(lead)?.ended && !videoOf(other)?.ended
                ? other
                : lead;
        if (side !== driver) return;
        if (follow !== side) setFollow(side);
        const t = v.currentTime;
        const own =
            side === clock
                ? chapters
                : chaptersOf(view.video[side].marks, lengths[side]);
        const chapter = own.find((c) => c.index === current);
        // Loop the step: back to its start once the video passes its end.
        if (loop && chapter && t >= chapter.end) {
            seekTo(chapter.index);
            return;
        }
        setTime(t);
        // Skipped steps share one instant: a seek to one of them stays on it, not on the last step at that time.
        const marks = view.video[side].marks;
        const here = stepAt(marks, t);
        const mine = marks.find((m) => m.index === current);
        const sameInstant =
            !!mine && marks.find((m) => m.index === here)?.at === mine.at;
        onStep(sameInstant ? current : here);
    };
    const onEnded = (side: Side) => {
        const chapter = chapters.find((c) => c.index === current);
        // The last step's chapter ends with the media: the loop starts it again from here, the browser having paused it.
        if (loop && side === clock && chapter) {
            seekTo(chapter.index);
            for (const [, other] of videos())
                other.play().catch(() => undefined);
            return;
        }
        // Side by side, the shorter recording ends first: the other keeps playing, and the button still pauses both.
        if (videos().every(([, other]) => other.ended || other.paused))
            setPlaying(false);
    };

    if (!view.video.base.available && !view.video.pr.available) return null;
    const chapter = chapters.find((c) => c.index === current);
    return (
        <section
            ref={box}
            aria-label="Recordings"
            className="bg-card-lv1 border-card-lv3/60 flex flex-col overflow-hidden rounded-xl border">
            <header className="border-card-lv3/45 flex flex-wrap items-center justify-between gap-2 border-b px-4 py-2">
                <div className="flex items-center gap-2 text-sm">
                    <span className="text-text-primary font-medium">
                        Recording
                    </span>
                    <span className="text-text-tertiary text-xs">
                        {view.chips.length} steps ·{" "}
                        {view.chips.filter((c) => c.differs).length} differ
                    </span>
                </div>
                {both && (
                    <div
                        role="group"
                        aria-label="Which recording"
                        className="bg-card-lv2 flex rounded-md p-0.5 text-xs">
                        {(
                            [
                                ["pr", "This PR"],
                                [
                                    "base",
                                    comparisonSideLabel("base", baseLabel),
                                ],
                                ["both", "Side by side"],
                            ] as const
                        ).map(([value, label]) => (
                            <button
                                key={value}
                                type="button"
                                aria-pressed={show === value}
                                onClick={() => {
                                    play(false);
                                    setShow(value);
                                    setFollow(value === "base" ? "base" : "pr");
                                }}
                                className={cn(
                                    "rounded px-2 py-0.5",
                                    show === value
                                        ? "bg-card-lv3 text-text-primary"
                                        : "text-text-secondary",
                                )}>
                                {label}
                            </button>
                        ))}
                    </div>
                )}
            </header>
            <div className="grid md:grid-cols-[minmax(0,1fr)_17rem]">
                <div className="flex min-w-0 flex-col gap-2 p-3">
                    <div
                        className={cn(
                            "relative grid gap-2",
                            show === "both" && "md:grid-cols-2",
                        )}>
                        {(["base", "pr"] as const)
                            .filter((s) => show === "both" || show === s)
                            .map((side) => (
                                <figure
                                    key={side}
                                    className="relative flex min-w-0 flex-col gap-1">
                                    {show === "both" && (
                                        <figcaption className="text-text-tertiary text-xs">
                                            {comparisonSideLabel(
                                                side,
                                                baseLabel,
                                            )}
                                        </figcaption>
                                    )}
                                    <EvidenceVideo
                                        ref={side === "base" ? baseRef : prRef}
                                        runId={runId}
                                        stepId={view.video[side].stepId}
                                        side={side}
                                        label={`Recording of ${comparisonSideLabel(side, baseLabel)}`}
                                        available={view.video[side].available}
                                        controls={false}
                                        onLoadedMetadata={(e) => {
                                            e.currentTarget.playbackRate = rate;
                                            // A video loads after the seek on arrival, and mounts fresh when the view
                                            // changes: it opens on the step shown, as the other one does.
                                            const mark = view.video[
                                                side
                                            ].marks.find(
                                                (m) => m.index === current,
                                            );
                                            if (mark)
                                                e.currentTarget.currentTime =
                                                    mark.at;
                                            const length =
                                                e.currentTarget.duration;
                                            setLengths((l) => ({
                                                ...l,
                                                [side]: Number.isFinite(length)
                                                    ? length
                                                    : 0,
                                            }));
                                        }}
                                        onTimeUpdate={(e) =>
                                            onTime(side, e.currentTarget)
                                        }
                                        onEnded={() => onEnded(side)}
                                    />
                                </figure>
                            ))}
                        {chip && (
                            <div
                                aria-live="polite"
                                className="pointer-events-none absolute inset-x-0 top-2 flex flex-col items-center gap-1">
                                <span className="max-w-[90%] truncate rounded-full bg-black/75 px-3 py-1 text-xs text-white">
                                    ▶ Step {chip.index + 1}: {chip.label}
                                </span>
                                <span
                                    className={cn(
                                        "max-w-[90%] truncate rounded-full px-3 py-0.5 text-xs text-white",
                                        chip.differs
                                            ? "bg-danger/85"
                                            : "bg-success/85",
                                    )}>
                                    {captionOf(chip, baseLabel)}
                                </span>
                            </div>
                        )}
                    </div>
                    <ol
                        aria-label="Chapters"
                        className="flex h-2 w-full gap-0.5">
                        {chapters.map((c) => {
                            const s = view.chips.find(
                                (x) => x.index === c.index,
                            );
                            const width =
                                duration > 0
                                    ? Math.max(
                                          0.5,
                                          ((c.end - c.at) / duration) * 100,
                                      )
                                    : 100 / Math.max(1, chapters.length);
                            const done = time >= c.end;
                            const inside = time >= c.at && time < c.end;
                            return (
                                <li
                                    key={c.index}
                                    style={{ width: `${width}%` }}
                                    className="min-w-1">
                                    <button
                                        type="button"
                                        onClick={() => seekTo(c.index)}
                                        title={`Step ${c.index + 1}: ${s?.label ?? ""} · ${formatClock(c.at)}–${formatClock(c.end)}`}
                                        aria-label={`Chapter ${c.index + 1}: ${s?.label ?? ""}, ${formatClock(c.at)} to ${formatClock(c.end)}`}
                                        className={cn(
                                            "block h-2 w-full rounded-sm transition-opacity",
                                            s ? stepTone(s) : "bg-card-lv3",
                                            !done && !inside && "opacity-40",
                                            c.index === current &&
                                                "ring-text-primary ring-1",
                                        )}
                                    />
                                </li>
                            );
                        })}
                    </ol>
                    <div className="flex flex-wrap items-center gap-1 text-xs">
                        <button
                            type="button"
                            aria-label="Previous step"
                            onClick={() => step(-1)}
                            className="hover:bg-card-lv2 rounded p-1">
                            <ChevronLeftIcon className="size-4" />
                        </button>
                        <button
                            type="button"
                            aria-label={
                                playing
                                    ? "Pause"
                                    : show === "both"
                                      ? "Play both"
                                      : "Play"
                            }
                            onClick={() => play(!playing)}
                            className="hover:bg-card-lv2 rounded p-1">
                            {playing ? (
                                <PauseIcon className="size-4" />
                            ) : (
                                <PlayIcon className="size-4" />
                            )}
                        </button>
                        <button
                            type="button"
                            aria-label="Next step"
                            onClick={() => step(1)}
                            className="hover:bg-card-lv2 rounded p-1">
                            <ChevronRightIcon className="size-4" />
                        </button>
                        <span className="text-text-secondary font-mono">
                            {formatClock(time)} / {formatClock(duration)}
                        </span>
                        {chip && (
                            <span className="text-text-primary min-w-0 flex-1 truncate">
                                · Step {chip.index + 1}: {chip.label}
                            </span>
                        )}
                        <button
                            type="button"
                            aria-pressed={loop}
                            aria-label="Loop this step"
                            title={
                                chapter
                                    ? `Loop ${formatClock(chapter.at)}–${formatClock(chapter.end)}`
                                    : "Loop this step"
                            }
                            onClick={() => setLoop(!loop)}
                            className={cn(
                                "hover:bg-card-lv2 rounded p-1",
                                loop && "bg-card-lv3",
                            )}>
                            <RepeatIcon className="size-4" />
                        </button>
                        <button
                            type="button"
                            aria-label={`Speed ${rate}x`}
                            onClick={() => {
                                const next =
                                    RATES[
                                        (RATES.indexOf(rate) + 1) % RATES.length
                                    ];
                                for (const [, v] of videos())
                                    v.playbackRate = next;
                                setRate(next);
                            }}
                            className="hover:bg-card-lv2 rounded px-1.5 py-1 font-mono">
                            {rate}x
                        </button>
                        <button
                            type="button"
                            aria-label="Full screen"
                            onClick={() =>
                                box.current
                                    ?.requestFullscreen?.()
                                    .catch(() => undefined)
                            }
                            className="hover:bg-card-lv2 rounded p-1">
                            <MaximizeIcon className="size-4" />
                        </button>
                    </div>
                </div>
                <aside className="border-card-lv3/45 flex max-h-[28rem] flex-col border-t md:border-t-0 md:border-l">
                    <p className="text-text-secondary px-3 pt-3 text-xs">
                        <span className="text-success">
                            ● {view.chips.filter((c) => !c.differs).length} same
                        </span>
                        {"  "}
                        <span className="text-danger">
                            ● {view.chips.filter((c) => c.differs).length}{" "}
                            differ
                        </span>
                    </p>
                    <ol
                        ref={list}
                        aria-label="Step timeline"
                        className="flex flex-col gap-0.5 overflow-y-auto p-2">
                        {view.chips.map((c) => (
                            <li key={c.index} data-step={c.index}>
                                <button
                                    type="button"
                                    onClick={() => seekTo(c.index)}
                                    aria-current={
                                        current === c.index ? "step" : undefined
                                    }
                                    aria-label={`Go to step ${c.index + 1} in both recordings`}
                                    className={cn(
                                        "flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-xs",
                                        current === c.index
                                            ? "bg-card-lv2"
                                            : "hover:bg-card-lv2/50",
                                    )}>
                                    <span
                                        className="flex shrink-0 items-center gap-0.5 pt-0.5"
                                        title={`${comparisonSideLabel("base", baseLabel)} / this PR`}>
                                        <OutcomeMark outcome={c.base} />
                                        <OutcomeMark outcome={c.pr} />
                                    </span>
                                    <span className="min-w-0 flex-1">
                                        <span
                                            className={cn(
                                                "block truncate",
                                                c.differs
                                                    ? "text-danger"
                                                    : "text-text-primary",
                                            )}>
                                            {c.index + 1}. {c.label}
                                        </span>
                                        {c.differs && c.why && (
                                            <span className="text-text-tertiary block truncate">
                                                {c.why}
                                            </span>
                                        )}
                                    </span>
                                    <span className="text-text-tertiary shrink-0 font-mono">
                                        {clockOf(
                                            view.video[lead].marks.find(
                                                (m) => m.index === c.index,
                                            )?.at,
                                        )}
                                    </span>
                                </button>
                            </li>
                        ))}
                    </ol>
                </aside>
            </div>
        </section>
    );
};
