"use client";

import { useRef, useState, type ReactNode } from "react";
import { Button } from "@components/ui/button";
import { Keycap } from "@components/ui/keycap";
import { ScrollArea } from "@components/ui/scroll-area";
import {
    Sheet,
    SheetClose,
    SheetContent,
    SheetDescription,
    SheetTitle,
} from "@components/ui/sheet";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@components/ui/tooltip";
import { useShortcut } from "@hooks/use-shortcut";
import {
    ArrowDownIcon,
    ArrowUpIcon,
    CheckIcon,
    ChevronRightIcon,
    Link2Icon,
    XIcon,
} from "lucide-react";
import { ClipboardHelpers } from "src/core/utils/clipboard";
import { cn } from "src/core/utils/components";

/** The items before and after the open one, in the order of the list. */
export type PanelNavigation = {
    onPrevious?: () => void;
    onNext?: () => void;
};

/** Closes the panel it is in: always at its top right. */
export const PanelClose = ({ label = "Close panel" }: { label?: string }) => (
    <SheetClose asChild>
        <Button
            type="button"
            size="icon-sm"
            variant="cancel"
            aria-label={label}
            className="size-11 shrink-0">
            <XIcon aria-hidden />
        </Button>
    </SheetClose>
);

/** Below this the panel covers the page, so the page behind it is inert. */
const coversPage = () =>
    typeof window !== "undefined" &&
    !!window.matchMedia?.("(width < 48rem)").matches;

/**
 * The side panel of one security issue, whatever found it: how bad and since
 * when, what it is, where, then what the caller puts in the body. The list
 * stays usable beside it.
 */
export function SecurityPanel({
    onClose,
    onPrevious,
    onNext,
    actions,
    meta,
    title,
    place,
    children,
}: PanelNavigation & {
    onClose: () => void;
    /** Buttons at the top right: one primary at most. */
    actions?: ReactNode;
    /** Severity, status and age: one line. */
    meta: ReactNode;
    title: string;
    /** Where it is and who owns it: one quiet line. */
    place?: ReactNode;
    children: ReactNode;
}) {
    const [modal] = useState(coversPage);
    const opener = useRef<Element | null>(null);
    useShortcut("k", () => onPrevious?.(), { enabled: !!onPrevious });
    useShortcut("j", () => onNext?.(), { enabled: !!onNext });

    return (
        <Sheet modal={modal} open onOpenChange={(open) => !open && onClose()}>
            <SheetContent
                className="w-full gap-0 py-0 md:max-w-2xl"
                // Focus stays on the row: the list is read with the panel
                // open. A panel over the whole page takes it, and gives it
                // back.
                onOpenAutoFocus={(e) => {
                    opener.current = document.activeElement;
                    e.preventDefault();
                    // The panel itself: a focused button opens its tooltip.
                    if (modal) (e.currentTarget as HTMLElement).focus();
                }}
                onCloseAutoFocus={(e) => {
                    e.preventDefault();
                    if (opener.current instanceof HTMLElement)
                        opener.current.focus({ preventScroll: true });
                }}
                onInteractOutside={(e) => e.preventDefault()}>
                <div className="flex flex-wrap items-center gap-1 py-2 pr-2 pl-3 sm:flex-nowrap sm:pr-3 sm:pl-5">
                    <IconAction
                        label="Next issue"
                        keycap="J"
                        disabled={!onNext}
                        onClick={onNext}>
                        <ArrowDownIcon />
                    </IconAction>
                    <IconAction
                        label="Previous issue"
                        keycap="K"
                        disabled={!onPrevious}
                        onClick={onPrevious}>
                        <ArrowUpIcon />
                    </IconAction>
                    <CopyLink />
                    <div className="order-last flex w-full items-center justify-end gap-2 pr-2 sm:order-none sm:ml-auto sm:w-auto sm:pr-0">
                        {actions}
                    </div>
                    <div className="ml-auto sm:ml-0">
                        <PanelClose label="Close issue" />
                    </div>
                </div>

                {/* Radix lays the viewport's content out as a table, which
                    grows to fit a code block that does not wrap and pushes
                    every line past the panel's edge. */}
                <ScrollArea
                    className="min-h-0 flex-1"
                    viewportClassName="[&>div]:block!">
                    <div className="flex flex-col gap-6 px-4 pt-3 pb-10 text-sm sm:px-6">
                        <header className="flex flex-col gap-2">
                            <div className="text-text-secondary flex flex-wrap items-center gap-2 text-xs">
                                {meta}
                            </div>
                            <SheetTitle className="text-lg leading-6 font-bold text-pretty wrap-anywhere">
                                {title}
                            </SheetTitle>
                            <SheetDescription
                                asChild
                                className="text-text-secondary text-xs wrap-anywhere">
                                <div>{place}</div>
                            </SheetDescription>
                        </header>
                        {children}
                    </div>
                </ScrollArea>
            </SheetContent>
        </Sheet>
    );
}

function IconAction({
    label,
    keycap,
    children,
    ...props
}: {
    label: string;
    keycap?: string;
    disabled?: boolean;
    onClick?: () => void;
    children: ReactNode;
}) {
    return (
        <Tooltip>
            <TooltipTrigger asChild>
                <Button
                    type="button"
                    size="icon-sm"
                    variant="cancel"
                    aria-label={label}
                    {...props}>
                    {children}
                </Button>
            </TooltipTrigger>
            <TooltipContent>
                {label} {keycap && <Keycap>{keycap}</Keycap>}
            </TooltipContent>
        </Tooltip>
    );
}

/** The page's address holds the open issue: the link opens it again. */
function CopyLink() {
    const [copied, setCopied] = useState(false);
    return (
        <IconAction
            label={copied ? "Link copied" : "Copy link"}
            onClick={() => {
                ClipboardHelpers.copyTextToClipboard(window.location.href);
                setCopied(true);
                setTimeout(() => setCopied(false), 1500);
            }}>
            {copied ? <CheckIcon /> : <Link2Icon />}
        </IconAction>
    );
}

/** A part of the panel that is always read: what can happen, how to fix. */
export function PanelBlock({
    title,
    children,
}: {
    title: string;
    children: ReactNode;
}) {
    return (
        <section className="flex flex-col gap-1.5">
            <h3 className="text-text-primary font-semibold">{title}</h3>
            <div className="text-text-secondary flex flex-col gap-2 leading-5 wrap-anywhere">
                {children}
            </div>
        </section>
    );
}

/** What has to be settled before anyone acts on it. */
export function PanelCheck({
    title,
    children,
    actions,
}: {
    title: string;
    children: ReactNode;
    actions?: ReactNode;
}) {
    return (
        <section
            aria-label={title}
            className="bg-card-lv2 flex flex-col gap-2 rounded-xl p-4">
            <h3 className="text-text-primary font-semibold">{title}</h3>
            <div className="text-text-secondary leading-5 wrap-anywhere">
                {children}
            </div>
            {actions && (
                <div className="[&_button]:bg-card-lv3 mt-1 flex flex-wrap gap-2">
                    {actions}
                </div>
            )}
        </section>
    );
}

/** The closed sections at the end of the panel, one under the other. */
export const PanelDetails = ({ children }: { children: ReactNode }) => (
    <div className="divide-card-lv2 border-card-lv2 flex flex-col divide-y border-y empty:hidden">
        {children}
    </div>
);

/** One closed section: its name, and in few words what is inside. */
export function PanelDetail({
    title,
    summary,
    children,
}: {
    title: string;
    summary?: string;
    children: ReactNode;
}) {
    return (
        <details className="group/detail">
            <summary className="hover:text-text-primary focus-visible:ring-ring flex min-h-11 cursor-pointer list-none items-center gap-2 rounded-md py-2 focus-visible:ring-2 [&::-webkit-details-marker]:hidden">
                <ChevronRightIcon
                    aria-hidden
                    className="text-text-tertiary size-4 shrink-0 transition-transform group-open/detail:rotate-90 motion-reduce:transition-none"
                />
                <span className="text-text-primary font-semibold">{title}</span>
                {summary && (
                    <span className="text-text-tertiary min-w-0 truncate text-xs">
                        {summary}
                    </span>
                )}
            </summary>
            <div className="text-text-secondary flex flex-col gap-3 pb-4 pl-6 leading-5 wrap-anywhere">
                {children}
            </div>
        </details>
    );
}

/** A long text stops at a few lines; the rest is one click away. */
export function LongText({
    text,
    short,
    className,
}: {
    text: string;
    /** Said instead of the text until "Show all"; without it, its first lines. */
    short?: string;
    className?: string;
}) {
    const [open, setOpen] = useState(false);
    const long = !!short || text.length > 280;
    return (
        <div className={className}>
            <p
                className={cn(
                    "whitespace-pre-wrap",
                    long && !short && !open && "line-clamp-4",
                )}>
                {short && !open ? short : text}
            </p>
            {long && (
                <button
                    type="button"
                    aria-expanded={open}
                    className="text-text-primary focus-visible:ring-ring mt-1 cursor-pointer rounded text-xs font-medium underline-offset-4 hover:underline focus-visible:ring-2"
                    onClick={() => setOpen(!open)}>
                    {open ? "Show less" : "Show all"}
                </button>
            )}
        </div>
    );
}

/** `src/app.py:12` list: the first few, the rest one click away. */
const PLACES_SHOWN = 10;
export function PlaceList({ places }: { places: ReactNode[] }) {
    const [all, setAll] = useState(false);
    const shown = all ? places : places.slice(0, PLACES_SHOWN);
    return (
        <>
            <ul aria-label="Places" className="flex flex-col gap-1.5">
                {shown.map((place, n) => (
                    <li key={n}>{place}</li>
                ))}
            </ul>
            {places.length > shown.length && (
                <button
                    type="button"
                    className="text-text-primary focus-visible:ring-ring w-fit cursor-pointer rounded text-xs font-medium underline-offset-4 hover:underline focus-visible:ring-2"
                    onClick={() => setAll(true)}>
                    Show {places.length - shown.length} more
                </button>
            )}
        </>
    );
}
