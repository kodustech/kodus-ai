"use client";

/* Hallmark · component: side-rail nav · genre: modern-minimal · theme: system-tokens (card-lv*, text-*, primary-light)
 * states: default · hover · focus · active · current · disabled (locked) · collapsed rail
 * contrast: pass (40–41) · tokens: pass (48) · responsive: pass (34, 49) · icons: pass (30, lucide only)
 * pre-emit critique: P4 H4 E4 S4 R4 V4
 */
import {
    createContext,
    Suspense,
    useContext,
    useEffect,
    useId,
    useMemo,
    useRef,
    useState,
    useSyncExternalStore,
} from "react";
import NextLink from "next/link";
import { usePathname, useRouter } from "next/navigation";
import {
    Command,
    CommandEmpty,
    CommandGroup,
    CommandInput,
    CommandItem,
    CommandList,
    CommandSeparator,
} from "@components/ui/command";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuLabel,
    DropdownMenuRadioGroup,
    DropdownMenuRadioItem,
    DropdownMenuSeparator,
    DropdownMenuTrigger,
} from "@components/ui/dropdown-menu";
import { SvgKodus } from "@components/ui/icons/SvgKodus";
import { Link } from "@components/ui/link";
import { magicModal } from "@components/ui/magic-modal";
import {
    Popover,
    PopoverContent,
    PopoverTrigger,
} from "@components/ui/popover";
import { toast } from "@components/ui/toaster/use-toast";
import {
    Tooltip,
    TooltipContent,
    TooltipTrigger,
} from "@components/ui/tooltip";
import {
    directoryScopeLabel,
    useCodeReviewScopes,
} from "@services/parameters/use-code-review-scopes";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import {
    ActivityIcon,
    BellIcon,
    BookOpenCheckIcon,
    Building2Icon,
    ChartColumnIcon,
    CheckIcon,
    ChevronRightIcon,
    ChevronsUpDownIcon,
    CogIcon,
    ContainerIcon,
    CreditCardIcon,
    FlaskConicalIcon,
    FolderGit2Icon,
    FolderIcon,
    FolderTreeIcon,
    GaugeIcon,
    GlobeIcon,
    KeyRoundIcon,
    Link2Icon,
    LockIcon,
    MessageSquareTextIcon,
    PanelLeftCloseIcon,
    PanelLeftOpenIcon,
    PlusIcon,
    ScanSearchIcon,
    Settings2Icon,
    ShieldIcon,
    type LucideIcon,
} from "lucide-react";
import { useQueryState } from "nuqs";
import { ErrorBoundary } from "react-error-boundary";
import { useFeatureFlags } from "src/app/(app)/settings/_components/context";
import { FEATURE_FLAGS, isReleasedTo } from "src/core/config/feature-flags";
import { useAllTeams } from "src/core/providers/all-teams-context";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { TEAM_STATUS } from "src/core/types";
import { cn } from "src/core/utils/components";
import { middleEllipsis } from "src/core/utils/middle-ellipsis";
import {
    hasUnsavedChanges,
    triggerNavigationBlock,
} from "src/core/utils/navigation-guard";
import { revalidateServerSideTag } from "src/core/utils/revalidate-server-side";
import { useFeatureGates } from "src/features/ee/subscription/_hooks/use-feature-gates";

import { CommandPalette } from "../navbar/_components/command-palette";
import { GithubStars } from "../navbar/_components/github-stars";
import { NotificationBell } from "../navbar/_components/notification-bell";
import { UserNav } from "../navbar/_components/user-nav";
import { useMainNavItems } from "../navbar/use-main-nav-items";
import { SIDEBAR_COLLAPSED_COOKIE } from "./collapsed-cookie";
import { NewTeamModal } from "./new-team-modal";
import { SidebarPlanStatus } from "./plan-status";
import { useScopeTools, type ScopeTarget } from "./scope-tools";

/**
 * The app's navigation: every destination in one left rail, Cloudflare-
 * style — workspace and search on top, the product areas (repositories
 * among them), code review settings with its scope picker and the
 * organization's settings, and the plan at the foot.
 *
 * Folds down to an icon rail (labels move into tooltips) and remembers that
 * in a cookie, so the server renders the chosen width on the first paint.
 */
const RailContext = createContext({ collapsed: false, serverCollapsed: false });
const unsubscribeNothing = () => undefined;
const subscribeNever = () => unsubscribeNothing;
/**
 * Whether the rail is folded, as this component may render it right now.
 *
 * The code review group sits in a Suspense boundary (it reads search params)
 * that hydrates after the rail. On a phone the rail has already folded by
 * then, so the group hydrated with a value the server never rendered and
 * React threw the tree away (#418). While a component hydrates, React reads
 * the server snapshot below, so it gets what the server rendered; right after,
 * the real value.
 */
const useRail = () => {
    const { collapsed, serverCollapsed } = useContext(RailContext);
    const hydrated = useSyncExternalStore(
        subscribeNever,
        () => true,
        () => false,
    );
    return hydrated ? collapsed : serverCollapsed;
};

// Every control in the rail: an instant keyboard ring (never faded in) and a
// pressed step one surface up. Links drop the DS link's focus underline for it.
const CONTROL_STATES =
    "focus:outline-none focus-visible:ring-2 focus-visible:ring-ring active:bg-card-lv3";

// Below a tablet width a 240px rail would take most of the screen, so the
// sidebar stays an icon rail there whatever the saved preference.
const NARROW_QUERY = "(max-width: 767px)";
// A menu opened from the rail (workspace, settings scope, account) is
// portaled outside the aside, but its trigger stays inside and says it is
// open. Popovers and tooltips of the page itself do not count.
const railMenuOpenIn = (aside: HTMLElement | null) =>
    !!aside?.querySelector("[aria-haspopup][aria-expanded='true']");
// A menu opened from the rail renders in a Radix portal. Tooltips share the
// same popper wrapper, so only menu-like content counts as a layer.
const RAIL_MENU_SELECTOR =
    "[data-radix-popper-content-wrapper] :is([role='menu'], [role='listbox'], [role='dialog'])";
const useIsNarrow = () =>
    useSyncExternalStore(
        (onChange) => {
            const query = window.matchMedia(NARROW_QUERY);
            query.addEventListener("change", onChange);
            return () => query.removeEventListener("change", onChange);
        },
        () => window.matchMedia(NARROW_QUERY).matches,
        () => false,
    );

export const AppSidebar = ({
    initialCollapsed = false,
}: {
    initialCollapsed?: boolean;
}) => {
    const pathname = usePathname();
    const mainItems = useMainNavItems();
    const [collapsedByChoice, setCollapsed] = useState(initialCollapsed);
    const isNarrow = useIsNarrow();
    const collapsed = collapsedByChoice || isNarrow;
    // Peek: hovering the expand control shows the full rail over the page,
    // without reflowing it, until the pointer leaves the rail. Clicking the
    // control while peeking keeps it open, as before.
    const [peekOpen, setPeeking] = useState(false);
    // A peek must not survive the viewport going narrow, where the rail is
    // forced: drop it (or one a pending timer plants) instead of hiding it,
    // or it lays the open rail over the page again when the viewport widens.
    if (isNarrow && peekOpen) setPeeking(false);
    // Only while folded by choice: a peek timer that fires after the rail was
    // opened must not lay the open rail over the page.
    const peeking = collapsed && peekOpen && !isNarrow;
    const showRail = collapsed && !peeking;
    const peekTimer = useRef<number | undefined>(undefined);
    const pointerOnRail = useRef(false);
    const asideRef = useRef<HTMLElement>(null);
    // Escape folds the rail, and the footer's layout changes with it, so the
    // control can slide back under a resting pointer: the browser reports
    // that as a fresh hover ~100ms later. Ignore hovers for a short moment
    // after Escape instead of reopening on that.
    const peekHoldUntil = useRef(0);
    const toggle = () => {
        const next = !collapsed;
        // A click within the intent delay (a tap fires hover and click
        // together) must not leave the timer to peek after the toggle.
        window.clearTimeout(peekTimer.current);
        // Folding can leave the control under the resting pointer, which the
        // browser reports as a fresh hover: don't peek straight back open.
        if (next) peekHoldUntil.current = Date.now() + 600;
        setCollapsed(next);
        setPeeking(false);
        document.cookie = `${SIDEBAR_COLLAPSED_COOKIE}=${next ? "1" : "0"}; path=/; max-age=31536000; samesite=lax`;
    };

    const startPeek = () => {
        if (!collapsed || isNarrow || Date.now() < peekHoldUntil.current)
            return;
        window.clearTimeout(peekTimer.current);
        // A short intent delay, so crossing the button doesn't flash it open.
        peekTimer.current = window.setTimeout(() => setPeeking(true), 150);
    };
    const cancelPeek = () => {
        if (!peeking) window.clearTimeout(peekTimer.current);
    };
    const endPeek = () => {
        window.clearTimeout(peekTimer.current);
        let waitedForMenu = false;
        const close = () => {
            if (pointerOnRail.current) return;
            // A menu opened from the rail renders in a portal, outside it:
            // wait for it to close first.
            if (railMenuOpenIn(asideRef.current)) {
                waitedForMenu = true;
                peekTimer.current = window.setTimeout(close, 300);
                return;
            }
            // The menu just closed under the pointer, and folding can slide
            // the control under it: hold off that synthetic re-hover.
            if (waitedForMenu) peekHoldUntil.current = Date.now() + 600;
            setPeeking(false);
        };
        peekTimer.current = window.setTimeout(close, 200);
    };
    useEffect(() => {
        if (!peeking) return;
        const onKey = (e: KeyboardEvent) => {
            if (e.key !== "Escape") return;
            // A menu opened from the rail, or a dialog such as the command
            // palette (not a popper), is the top layer: this Escape closes
            // it, not the peek.
            if (
                document.querySelector(RAIL_MENU_SELECTOR) ||
                document.querySelector("[role='dialog'][data-state='open']")
            )
                return;
            // Only a pointer already on the rail can be re-hovered by the
            // control moving under it; a hover from the page is genuine.
            if (pointerOnRail.current) peekHoldUntil.current = Date.now() + 600;
            window.clearTimeout(peekTimer.current);
            setPeeking(false);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [peeking]);
    // React counts a portaled rail menu as inside the aside, so moving onto
    // it fires no leave — and when that menu closes over the page, no leave
    // ever comes and the peek stayed open. Close from the pointer instead.
    useEffect(() => {
        if (!peeking) return;
        const onPointerMove = (e: PointerEvent) => {
            const aside = asideRef.current;
            if (!pointerOnRail.current || railMenuOpenIn(aside)) return;
            if (aside?.contains(e.target as Node)) return;
            pointerOnRail.current = false;
            window.clearTimeout(peekTimer.current);
            peekTimer.current = window.setTimeout(() => {
                if (!pointerOnRail.current && !railMenuOpenIn(asideRef.current))
                    setPeeking(false);
            }, 200);
        };
        document.addEventListener("pointermove", onPointerMove);
        return () => document.removeEventListener("pointermove", onPointerMove);
    }, [peeking]);
    useEffect(() => () => window.clearTimeout(peekTimer.current), []);

    const canReadCodeReviewSettings = usePermission(
        Action.Read,
        ResourceType.CodeReviewSettings,
    );

    // The server renders the saved choice only: it cannot know the viewport.
    const railValue = useMemo(
        () => ({ collapsed: showRail, serverCollapsed: initialCollapsed }),
        [showRail, initialCollapsed],
    );

    // The nav scrolls once the groups are open; keep the current page's item
    // in view instead of leaving it cut off under the plan panel.
    const navRef = useRef<HTMLElement>(null);
    useEffect(() => {
        navRef.current
            ?.querySelector<HTMLElement>('a[aria-current="page"]')
            ?.scrollIntoView({ block: "nearest" });
    }, [pathname]);

    return (
        <RailContext.Provider value={railValue}>
            <aside
                ref={asideRef}
                data-collapsed={collapsed}
                data-peeking={peeking || undefined}
                onMouseEnter={() => {
                    pointerOnRail.current = true;
                    if (peeking) window.clearTimeout(peekTimer.current);
                }}
                onMouseLeave={() => {
                    pointerOnRail.current = false;
                    if (peeking) endPeek();
                }}
                // Picking a destination from the peeked rail closes it.
                onClickCapture={(e) => {
                    if (
                        peeking &&
                        (e.target as HTMLElement).closest("a[href]")
                    ) {
                        window.clearTimeout(peekTimer.current);
                        setPeeking(false);
                    }
                }}
                className={cn(
                    // Width snaps, never animates: a width transition reflows
                    // the whole page on every frame.
                    "bg-card-lv1 border-card-lv3/60 z-40 flex h-full shrink-0 flex-col overflow-hidden border-r",
                    collapsed ? "w-14" : "w-60",
                    // A peek keeps the rail's 56px in the row and lays the
                    // rest over the page, so the page doesn't reflow.
                    peeking && "relative z-50 -mr-[184px] w-60 shadow-2xl",
                )}>
                <div
                    className={cn(
                        "flex flex-col gap-3 pt-4 pb-3",
                        showRail ? "items-center px-2" : "px-3",
                    )}>
                    {showRail ? (
                        <NextLink
                            href="/"
                            aria-label="Kodus home"
                            className="flex items-center">
                            {/* The mark alone: the first 40 units of the logo. */}
                            <SvgKodus
                                viewBox="0 0 40 40"
                                width="28"
                                className="h-7 min-h-7 w-7"
                            />
                        </NextLink>
                    ) : (
                        <NextLink href="/" className="flex items-center px-1">
                            <SvgKodus className="h-7 max-w-max" />
                        </NextLink>
                    )}
                    <WorkspaceSwitcher />
                    {showRail ? (
                        <RailTooltip label="Search (⌘K)">
                            <span>
                                <CommandPalette variant="rail" />
                            </span>
                        </RailTooltip>
                    ) : (
                        <CommandPalette variant="sidebar" />
                    )}
                </div>

                <nav
                    ref={navRef}
                    aria-label="Main"
                    className={cn(
                        "flex min-h-0 flex-1 [scrollbar-width:thin] flex-col overflow-x-hidden overflow-y-auto pt-1 pb-4",
                        showRail ? "gap-3 px-2" : "gap-5 px-3",
                    )}>
                    <ul className="flex flex-col gap-0.5">
                        {mainItems
                            .filter((item) => item.visible)
                            .map((item) => (
                                <SidebarItem
                                    key={item.id}
                                    href={item.href}
                                    icon={item.icon}
                                    label={item.label}
                                    badge={item.badge}
                                    attention={item.attention}
                                    active={
                                        item.matcher
                                            ? item.matcher(pathname)
                                            : pathname.startsWith(item.href)
                                    }
                                />
                            ))}
                    </ul>

                    {canReadCodeReviewSettings && (
                        <Suspense fallback={null}>
                            <CodeReviewGroup />
                        </Suspense>
                    )}

                    <OrganizationGroup />
                </nav>

                <div
                    className={cn(
                        "flex flex-col gap-1 px-2 pt-2 pb-1",
                        showRail && "items-center",
                    )}>
                    {/* Too wide for the rail, like it was for phones in
                        the top bar. */}
                    {!showRail && (
                        <ErrorBoundary fallback={null}>
                            <div className="flex px-1 pb-1">
                                <GithubStars />
                            </div>
                        </ErrorBoundary>
                    )}
                    <SidebarPlanStatus collapsed={showRail} />
                    {!isNarrow && (
                        <RailTooltip label="Expand sidebar">
                            <button
                                type="button"
                                onClick={toggle}
                                onMouseEnter={startPeek}
                                onMouseLeave={cancelPeek}
                                aria-label={
                                    peeking
                                        ? "Keep sidebar open"
                                        : collapsed
                                          ? "Expand sidebar"
                                          : "Collapse sidebar"
                                }
                                aria-expanded={!collapsed}
                                className={cn(
                                    "text-text-tertiary hover:bg-card-lv2 hover:text-text-primary flex h-8 items-center gap-2.5 rounded-lg text-sm transition-colors",
                                    CONTROL_STATES,
                                    showRail
                                        ? "w-9 justify-center"
                                        : "w-full px-2.5",
                                )}>
                                {showRail ? (
                                    <PanelLeftOpenIcon className="size-4" />
                                ) : peeking ? (
                                    <>
                                        <PanelLeftOpenIcon className="size-4" />
                                        Keep open
                                    </>
                                ) : (
                                    <>
                                        <PanelLeftCloseIcon className="size-4" />
                                        Collapse
                                    </>
                                )}
                            </button>
                        </RailTooltip>
                    )}
                </div>

                <div
                    className={cn(
                        "border-card-lv3/60 flex gap-1 border-t px-2 py-2",
                        showRail ? "flex-col items-center" : "items-center",
                    )}>
                    <div className={cn(!showRail && "min-w-0 flex-1")}>
                        <UserNav variant={showRail ? "rail" : "sidebar"} />
                    </div>
                    <NotificationBell />
                </div>
            </aside>
        </RailContext.Provider>
    );
};

/** A tooltip carrying the label that the collapsed rail no longer shows. */
const RailTooltip = ({
    label,
    alsoWhen = false,
    children,
}: {
    label: string;
    /** Show it in the open sidebar too, e.g. when a name was shortened. */
    alsoWhen?: boolean;
    children: React.ReactElement;
}) => {
    const collapsed = useRail();
    if (!collapsed && !alsoWhen) return children;

    return (
        // Hover waits so sweeping the pointer down the rail doesn't flash a
        // label per icon; keyboard focus shows it at once.
        <Tooltip delayDuration={500}>
            <TooltipTrigger asChild>{children}</TooltipTrigger>
            <TooltipContent side="right">{label}</TooltipContent>
        </Tooltip>
    );
};

const SidebarGroup = ({
    label,
    collapsible,
    active,
    children,
}: React.PropsWithChildren<{
    label: string;
    /** Folds the group away; it opens by itself while one of its pages is current. */
    collapsible?: boolean;
    active?: boolean;
}>) => {
    const [openByChoice, setOpenByChoice] = useState<boolean | undefined>();
    const open = !collapsible || (openByChoice ?? Boolean(active));
    const collapsed = useRail();
    const headingId = useId();

    if (collapsed) {
        return (
            <div className="flex flex-col gap-0.5">
                <div className="bg-card-lv3/60 mx-2 mb-1.5 h-px" aria-hidden />
                <ul aria-label={label} className="flex flex-col gap-0.5">
                    {children}
                </ul>
            </div>
        );
    }

    return (
        <div className="flex flex-col gap-1">
            {collapsible ? (
                <button
                    type="button"
                    aria-expanded={open}
                    onClick={() => setOpenByChoice(!open)}
                    className={cn(
                        "text-text-tertiary hover:text-text-secondary flex items-center gap-1 rounded-md px-2.5 text-left text-[11px] font-semibold tracking-wide uppercase transition-colors",
                        CONTROL_STATES,
                        "active:bg-transparent",
                    )}>
                    <span id={headingId} className="flex-1">
                        {label}
                    </span>
                    <ChevronRightIcon
                        aria-hidden
                        className={cn(
                            "size-3.5 transition-transform motion-reduce:transition-none",
                            open && "rotate-90",
                        )}
                    />
                </button>
            ) : (
                <span
                    id={headingId}
                    className="text-text-tertiary px-2.5 text-[11px] font-semibold tracking-wide uppercase">
                    {label}
                </span>
            )}
            {open && (
                <ul
                    aria-labelledby={headingId}
                    className="flex flex-col gap-0.5">
                    {children}
                </ul>
            )}
        </div>
    );
};

const SidebarItem = ({
    href,
    icon: Icon,
    label,
    active,
    badge,
    attention,
    locked,
    prefetch,
}: {
    href: string;
    icon: LucideIcon;
    label: string;
    active: boolean;
    badge?: React.ReactNode;
    attention?: boolean;
    locked?: boolean;
    prefetch?: boolean;
}) => {
    const collapsed = useRail();

    return (
        <RailTooltip label={locked ? `${label} · higher plan` : label}>
            <li>
                <Link
                    href={href}
                    prefetch={prefetch}
                    noHoverUnderline
                    aria-label={collapsed ? label : undefined}
                    aria-current={active ? "page" : undefined}
                    className={cn(
                        "text-text-secondary hover:bg-card-lv2 hover:text-text-primary link-focused:no-underline flex h-8 w-full items-center gap-2.5 rounded-lg text-sm transition-colors",
                        CONTROL_STATES,
                        collapsed ? "relative h-9 justify-center" : "px-2.5",
                        active &&
                            "bg-card-lv2 text-text-primary [&>svg:first-child]:text-primary-light font-semibold",
                    )}>
                    <Icon
                        className="text-text-tertiary size-4 shrink-0"
                        aria-hidden
                    />
                    {collapsed && attention && (
                        <span
                            aria-hidden
                            className="bg-warning ring-card-lv1 absolute top-1.5 right-2 size-2 rounded-full ring-2"
                        />
                    )}
                    {!collapsed && (
                        <>
                            <span className="min-w-0 flex-1 truncate">
                                {label}
                            </span>
                            {badge}
                            {locked && (
                                <LockIcon
                                    aria-label="Higher plan"
                                    className="text-text-tertiary size-3.5 shrink-0"
                                />
                            )}
                        </>
                    )}
                </Link>
            </li>
        </RailTooltip>
    );
};

const WorkspaceSwitcher = () => {
    const { teams } = useAllTeams();
    const { teamId, setTeamId } = useSelectedTeamId();
    const current = teams.find((team) => team.uuid === teamId);
    const collapsed = useRail();
    const router = useRouter();
    const canCreateTeam = usePermission(
        Action.Create,
        ResourceType.OrganizationSettings,
    );

    const openNewTeamModal = () =>
        magicModal.show(() => (
            <NewTeamModal
                onCreated={(team) => {
                    // The team list is read on the server, so it must be
                    // refreshed before the switcher can show the new team.
                    setTeamId(team.uuid);
                    revalidateServerSideTag("teams-list")
                        .then(() => router.refresh())
                        .catch(() =>
                            toast({
                                variant: "danger",
                                title: "Team created. Reload the page to see it.",
                            }),
                        );
                }}
            />
        ));

    const changeWorkspace = (nextTeamId: string) => {
        setTeamId(nextTeamId);
        const team = teams.find((item) => item.uuid === nextTeamId);
        toast({
            variant: "info",
            description: (
                <span>
                    Workspace changed to{" "}
                    <span className="text-primary-light font-bold">
                        {team?.name}
                    </span>
                </span>
            ),
        });
    };

    return (
        <DropdownMenu>
            <RailTooltip label={`Workspace: ${current?.name ?? ""}`}>
                <DropdownMenuTrigger asChild>
                    {/* A quiet row, not a card: most organizations have one
                        workspace, so it names where you are rather than
                        competing with the navigation below it. */}
                    <button
                        type="button"
                        aria-label={`Workspace: ${current?.name ?? ""}. Change workspace`}
                        className={cn(
                            "text-text-secondary hover:bg-card-lv2 hover:text-text-primary flex items-center gap-2 rounded-lg text-left text-sm transition-colors",
                            CONTROL_STATES,
                            collapsed
                                ? "size-9 justify-center"
                                : "h-8 w-full px-2",
                        )}>
                        <span className="bg-card-lv3 text-text-secondary flex size-5 shrink-0 items-center justify-center rounded text-[10px] font-semibold uppercase">
                            {current?.name?.[0] ?? "?"}
                        </span>
                        {!collapsed && (
                            <>
                                <span className="min-w-0 flex-1 truncate font-medium">
                                    {current?.name}
                                </span>
                                <ChevronsUpDownIcon className="text-text-tertiary size-3.5 shrink-0" />
                            </>
                        )}
                    </button>
                </DropdownMenuTrigger>
            </RailTooltip>
            <DropdownMenuContent
                className="w-54"
                align="start"
                side={collapsed ? "right" : "bottom"}>
                <DropdownMenuLabel>Workspaces</DropdownMenuLabel>
                <DropdownMenuRadioGroup
                    value={teamId}
                    onValueChange={changeWorkspace}>
                    {teams.map((team) => (
                        <DropdownMenuRadioItem
                            key={team.uuid}
                            value={team.uuid}
                            disabled={team.status !== TEAM_STATUS.ACTIVE}>
                            {team.name}
                        </DropdownMenuRadioItem>
                    ))}
                </DropdownMenuRadioGroup>
                {canCreateTeam && (
                    <>
                        <DropdownMenuSeparator />
                        <DropdownMenuItem onSelect={openNewTeamModal}>
                            <PlusIcon className="size-4" />
                            New team
                        </DropdownMenuItem>
                    </>
                )}
            </DropdownMenuContent>
        </DropdownMenu>
    );
};

// Same pages, in the same order, as the settings tab band.
const CODE_REVIEW_PAGES: Array<{
    href: string;
    label: string;
    icon: LucideIcon;
    repoOnly?: boolean;
    /** Shown only to an org the catalog feature is released to. */
    release?: keyof typeof FEATURE_FLAGS;
}> = [
    { href: "general", label: "General", icon: Settings2Icon },
    { href: "approval", label: "Approval", icon: BookOpenCheckIcon },
    { href: "risk", label: "Risk assessment", icon: ShieldIcon },
    { href: "routing", label: "Routing", icon: Settings2Icon },
    { href: "review-scope", label: "What to review", icon: ScanSearchIcon },
    { href: "kody-rules", label: "Kody Rules", icon: BookOpenCheckIcon },
    {
        href: "output",
        label: "What Kody writes",
        icon: MessageSquareTextIcon,
    },
    {
        href: "linked-repositories",
        label: "Linked repositories",
        icon: Link2Icon,
        // Relationships are directional and repo-scoped (#1576).
        repoOnly: true,
    },
];

type Scope = ScopeTarget;

/** The pages a scope can open: Linked repositories is repository-only. */
const pagesAt = (scope: Scope, flags: Parameters<typeof isReleasedTo>[1]) => {
    const isRepository = scope.repositoryId !== "global" && !scope.directoryId;
    return CODE_REVIEW_PAGES.filter(
        (page) =>
            (!page.repoOnly || isRepository) &&
            isReleasedTo(page.release, flags),
    ).map((page) => page.href);
};

const CODE_REVIEW_PATH = /^\/settings\/code-review\/([^/]+)(?:\/([^/?#]+))?/;

const CodeReviewGroup = () => {
    const pathname = usePathname();
    const featureFlags = useFeatureFlags();
    const [queryDirectoryId] = useQueryState("directoryId");
    const collapsed = useRail();
    const scopeTools = useScopeTools();
    const setCompactTools = scopeTools?.setCompact;
    // Lent by the settings layout, like the tools below: counting needs the
    // full configuration.
    const renderOverrideCount = scopeTools?.renderOverrideCount;
    // The lent scope tools (menu, kodus-config.yml badge) switch to their
    // compact form in the rail rather than disappear from it.
    useEffect(() => {
        setCompactTools?.(collapsed);
    }, [collapsed, setCompactTools]);
    const match = CODE_REVIEW_PATH.exec(pathname);
    const scope: Scope = {
        repositoryId: match?.[1] ?? "global",
        directoryId: (match && queryDirectoryId) || undefined,
    };
    const currentPage = match?.[2];
    const isRepositoryLevel =
        scope.repositoryId !== "global" && !scope.directoryId;

    const hrefFor = (target: Scope, page: string) => {
        const base = `/settings/code-review/${target.repositoryId}/${page}`;
        return target.directoryId
            ? `${base}?directoryId=${target.directoryId}`
            : base;
    };

    return (
        <SidebarGroup label="Code review">
            <li
                className={cn(
                    "mb-1 flex flex-col gap-1",
                    collapsed && "items-center",
                )}>
                <div
                    className={cn(
                        "flex items-center gap-1",
                        collapsed && "w-full flex-col",
                    )}>
                    <div
                        className={cn(
                            "min-w-0",
                            collapsed ? "w-full" : "flex-1",
                        )}>
                        <ScopeSelector
                            scope={scope}
                            pageFor={(target) => {
                                const targetIsRepository =
                                    target.repositoryId !== "global" &&
                                    !target.directoryId;
                                const page = CODE_REVIEW_PAGES.find(
                                    (item) => item.href === currentPage,
                                );
                                return page &&
                                    (!page.repoOnly || targetIsRepository) &&
                                    isReleasedTo(page.release, featureFlags)
                                    ? page.href
                                    : "general";
                            }}
                            hrefFor={hrefFor}
                        />
                    </div>
                    {/* The settings layout lends the scope's options menu here
                        and its kodus-config.yml badge below (scope-tools.tsx);
                        empty on any other page. Kept in the rail too: the menu
                        is the only way to delete a repository's configuration,
                        and narrow screens always get the rail. */}
                    <div
                        ref={scopeTools?.setActionsSlot}
                        className="flex shrink-0 items-center empty:hidden"
                    />
                </div>
                <div
                    ref={scopeTools?.setStatusSlot}
                    className={cn(
                        "flex empty:hidden",
                        collapsed ? "justify-center" : "px-1",
                    )}
                />
            </li>
            {CODE_REVIEW_PAGES.filter(
                (page) =>
                    (!page.repoOnly || isRepositoryLevel) &&
                    isReleasedTo(page.release, featureFlags),
            ).map((page) => (
                <SidebarItem
                    key={page.href}
                    href={hrefFor(scope, page.href)}
                    icon={page.icon}
                    label={page.label}
                    active={currentPage === page.href}
                    badge={renderOverrideCount?.({
                        scope,
                        pages: [page.href],
                    })}
                    // Full-route prefetch, as the settings tabs had: the
                    // pages are client components over one shared layout,
                    // so a switch is instant rather than a round trip.
                    prefetch
                />
            ))}
        </SidebarGroup>
    );
};

const ScopeSelector = ({
    scope,
    pageFor,
    hrefFor,
}: {
    scope: Scope;
    pageFor: (target: Scope) => string;
    hrefFor: (target: Scope, page: string) => string;
}) => {
    const router = useRouter();
    const collapsed = useRail();
    const [open, setOpen] = useState(false);
    const scopes = useCodeReviewScopes();
    // Only while a settings page lends them: adding a directory scope
    // and counting overrides need the full config those pages
    // load.
    const scopeTools = useScopeTools();
    const featureFlags = useFeatureFlags();
    const addDirectory = scopeTools?.addDirectory;
    const countFor = (target: Scope) =>
        scopeTools?.renderOverrideCount?.({
            scope: target,
            pages: pagesAt(target, featureFlags),
        });
    const canReadRepositories = usePermission(
        Action.Read,
        ResourceType.GitSettings,
    );

    // A repository that inherits Global is still an editable settings scope.
    const repositories = useMemo(
        () =>
            [...scopes].sort((a, b) =>
                (a.name ?? "").localeCompare(b.name ?? "", undefined, {
                    sensitivity: "base",
                }),
            ),
        [scopes],
    );

    const repository = repositories.find(
        (item) => item.id === scope.repositoryId,
    );
    const directory = repository?.directories.find(
        (item) => item.id === scope.directoryId,
    );
    const name =
        scope.repositoryId === "global"
            ? "Global"
            : (repository?.name ?? "Repository");
    // A directory scope gets its own line: sharing one with the repository
    // name, the path — the part that tells two directories apart — was the
    // first thing the rail's width cut off.
    const path = directory ? directoryScopeLabel(directory) : undefined;
    const label = path ? `${name} ${path}` : name;
    const displayName = middleEllipsis(name, path ? 22 : 36);
    // The full name only needs a tooltip when some of it is hidden: the
    // middle cut, or a path long enough for the left clip to eat into.
    const shortened = displayName !== name || (path?.length ?? 0) > 24;
    const ScopeIcon =
        scope.repositoryId === "global"
            ? GlobeIcon
            : directory
              ? FolderTreeIcon
              : FolderIcon;

    const go = (href: string) => {
        setOpen(false);
        if (hasUnsavedChanges()) {
            triggerNavigationBlock();
            return;
        }
        router.push(href);
    };
    const goToScope = (target: Scope) => go(hrefFor(target, pageFor(target)));

    const isCurrent = (target: Scope) =>
        target.repositoryId === scope.repositoryId &&
        target.directoryId === scope.directoryId;

    return (
        <Popover open={open} onOpenChange={setOpen}>
            <RailTooltip
                label={collapsed ? `Scope: ${label}` : label}
                alsoWhen={shortened}>
                <PopoverTrigger asChild>
                    <button
                        type="button"
                        aria-label={`Settings scope: ${label}. Change scope`}
                        className={cn(
                            "border-card-lv3 hover:bg-card-lv2 focus-visible:ring-ring flex items-center gap-2 rounded-lg border text-left text-sm transition-colors focus:outline-none focus-visible:ring-2",
                            collapsed
                                ? "h-9 w-full justify-center"
                                : "min-h-8 w-full px-2.5 py-1",
                        )}>
                        <ScopeIcon
                            className="text-text-tertiary size-4 shrink-0"
                            aria-hidden
                        />
                        {!collapsed && (
                            <>
                                <span className="flex min-w-0 flex-1 flex-col leading-tight">
                                    {/* A repository scope may take two lines,
                                        broken at its hyphens, and past that
                                        loses its middle, not an end: the
                                        start names the product, the end
                                        tells "kodus-service-billing" from
                                        "kodus-service-analytics". Beside a
                                        path it keeps one line. */}
                                    <span
                                        className={cn(
                                            "font-medium",
                                            path
                                                ? "truncate"
                                                : "line-clamp-2 [overflow-wrap:anywhere]",
                                        )}>
                                        {displayName}
                                    </span>
                                    {path && (
                                        // Clipped from the left, so a long path keeps
                                        // its last folder in view.
                                        <span className="text-text-tertiary truncate text-left font-mono text-[11px] [direction:rtl]">
                                            <bdi>{path}</bdi>
                                        </span>
                                    )}
                                </span>
                                {countFor(scope)}
                                <ChevronsUpDownIcon className="text-text-tertiary size-3.5 shrink-0" />
                            </>
                        )}
                    </button>
                </PopoverTrigger>
            </RailTooltip>
            <PopoverContent
                align="start"
                side="right"
                className="max-h-none w-[22rem] overflow-visible p-0">
                <Command>
                    <CommandInput placeholder="Search repositories and directories…" />
                    <CommandList>
                        <CommandEmpty>No repository matches.</CommandEmpty>
                        <CommandGroup heading="Scope">
                            <ScopeItem
                                value="global"
                                icon={GlobeIcon}
                                label="Global"
                                sublabel="applies to every repository"
                                count={countFor({ repositoryId: "global" })}
                                selected={isCurrent({ repositoryId: "global" })}
                                onSelect={() =>
                                    goToScope({ repositoryId: "global" })
                                }
                            />
                        </CommandGroup>
                        <CommandGroup heading="Repositories">
                            {repositories.map((item) => (
                                <div key={item.id}>
                                    <ScopeItem
                                        value={`repo-${item.id}`}
                                        keywords={[item.name]}
                                        icon={FolderIcon}
                                        label={item.name}
                                        sublabel={
                                            item.isSelected
                                                ? undefined
                                                : "Inherits Global"
                                        }
                                        count={countFor({
                                            repositoryId: item.id,
                                        })}
                                        selected={isCurrent({
                                            repositoryId: item.id,
                                        })}
                                        onSelect={() =>
                                            goToScope({
                                                repositoryId: item.id,
                                            })
                                        }
                                    />
                                    {item.directories.map((dir) => (
                                        <ScopeItem
                                            key={dir.id}
                                            value={`dir-${dir.id}`}
                                            keywords={[
                                                item.name,
                                                ...(dir.paths ?? []),
                                            ]}
                                            icon={FolderTreeIcon}
                                            label={item.name}
                                            sublabel={directoryScopeLabel(dir)}
                                            indent
                                            count={countFor({
                                                repositoryId: item.id,
                                                directoryId: dir.id,
                                            })}
                                            selected={isCurrent({
                                                repositoryId: item.id,
                                                directoryId: dir.id,
                                            })}
                                            onSelect={() =>
                                                goToScope({
                                                    repositoryId: item.id,
                                                    directoryId: dir.id,
                                                })
                                            }
                                        />
                                    ))}
                                </div>
                            ))}
                        </CommandGroup>
                    </CommandList>
                    {(addDirectory || canReadRepositories) && (
                        <>
                            <CommandSeparator className="bg-card-lv3" />
                            <div className="p-1">
                                {addDirectory && (
                                    <button
                                        type="button"
                                        onClick={() => {
                                            setOpen(false);
                                            addDirectory();
                                        }}
                                        className={cn(
                                            "text-text-secondary hover:bg-card-lv2 hover:text-text-primary flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors",
                                            CONTROL_STATES,
                                        )}>
                                        <PlusIcon className="size-4 shrink-0" />
                                        Add directory scope
                                    </button>
                                )}
                                {canReadRepositories && (
                                    <button
                                        type="button"
                                        onClick={() => go("/settings/git")}
                                        className={cn(
                                            "text-text-secondary hover:bg-card-lv2 hover:text-text-primary flex h-8 w-full items-center gap-2 rounded-md px-2 text-left text-[13px] transition-colors",
                                            CONTROL_STATES,
                                        )}>
                                        <FolderGit2Icon className="size-4 shrink-0" />
                                        Choose which repositories Kody reviews
                                    </button>
                                )}
                            </div>
                        </>
                    )}
                </Command>
            </PopoverContent>
        </Popover>
    );
};

const ScopeItem = ({
    value,
    keywords,
    icon: Icon,
    label,
    sublabel,
    indent,
    count,
    selected,
    onSelect,
}: {
    value: string;
    keywords?: string[];
    icon: LucideIcon;
    label: string;
    sublabel?: string;
    indent?: boolean;
    count?: React.ReactNode;
    selected: boolean;
    onSelect: () => void;
}) => (
    <CommandItem
        value={value}
        keywords={keywords}
        onSelect={onSelect}
        aria-current={selected ? "true" : undefined}
        className={cn("min-h-8 gap-2 py-1.5 text-[13px]", indent && "pl-8")}>
        <Icon className="text-text-tertiary size-4 shrink-0" aria-hidden />
        <span className="flex min-w-0 flex-1 items-baseline gap-2">
            {/* The 70% cap only makes room for a path beside it. */}
            <span
                title={label}
                className={cn("truncate", sublabel && "max-w-[70%] shrink-0")}>
                {middleEllipsis(label, sublabel ? 24 : 40)}
            </span>
            {sublabel && (
                <span className="text-text-tertiary min-w-0 truncate font-mono text-[11px]">
                    {sublabel}
                </span>
            )}
        </span>
        {count}
        {selected && (
            <CheckIcon
                className="text-primary-light size-4 shrink-0"
                aria-hidden
            />
        )}
    </CommandItem>
);

const OrganizationGroup = () => {
    const featureFlags = useFeatureFlags();
    const pathname = usePathname();
    const gates = useFeatureGates();
    const canEditOrg = usePermission(
        Action.Update,
        ResourceType.OrganizationSettings,
    );
    const canReadBilling = usePermission(Action.Read, ResourceType.Billing);
    const canReadLogs = usePermission(Action.Read, ResourceType.Logs);
    const canReadTokenUsage = usePermission(
        Action.Read,
        ResourceType.TokenUsage,
    );
    const canReadRuntimeEnvironments = usePermission(
        Action.Read,
        ResourceType.RuntimeEnvironment,
    );
    // Same rule as the organization sub-sidebar: listed on every plan, the
    // page shows the locked preview.
    const ssoLocked = !gates.sso;

    const items: Array<{
        href: string;
        label: string;
        icon: LucideIcon;
        visible: boolean;
        locked?: boolean;
        /** Prefix that marks the item current, when wider than `href`. */
        match?: string;
    }> = [
        {
            href: "/organization/general",
            label: "General",
            icon: CogIcon,
            visible: canEditOrg,
        },
        {
            href: "/organization/sso",
            label: "SSO",
            icon: ShieldIcon,
            visible: canEditOrg,
            locked: ssoLocked,
        },
        {
            // "Cockpit" alone would read as a second link to the dashboard.
            href: "/organization/cockpit",
            label: "Cockpit visibility",
            icon: GaugeIcon,
            visible: canEditOrg,
        },
        {
            href: "/organization/cli-keys",
            label: "CLI keys",
            icon: KeyRoundIcon,
            visible: canEditOrg,
        },
        {
            href: "/organization/notifications",
            label: "Notifications",
            icon: BellIcon,
            visible: canEditOrg,
        },
        {
            href: "/settings/subscription",
            label: "Billing",
            icon: CreditCardIcon,
            visible: canReadBilling,
        },
        {
            href: "/user-logs",
            label: "Activity logs",
            icon: ActivityIcon,
            visible: canReadLogs,
            locked: !gates.activityLogs,
        },
        {
            href: "/token-usage",
            label: "Usage",
            icon: ChartColumnIcon,
            visible: canReadTokenUsage,
        },
    ];

    const visible = items.filter((item) => item.visible);
    const collapsed = useRail();
    if (visible.length === 0) return null;

    const isCurrent = (item: { href: string; match?: string }) =>
        item.match
            ? pathname === item.match || pathname.startsWith(`${item.match}/`)
            : pathname.startsWith(item.href);
    const isActive = visible.some(isCurrent);

    if (collapsed) {
        // Eight icons would outgrow a laptop screen; one opens them all.
        return (
            <div className="flex flex-col gap-0.5">
                <div className="bg-card-lv3/60 mx-2 mb-1.5 h-px" aria-hidden />
                <DropdownMenu>
                    <RailTooltip label="Organization">
                        <DropdownMenuTrigger asChild>
                            <button
                                type="button"
                                aria-label="Organization settings"
                                className={cn(
                                    "text-text-secondary hover:bg-card-lv2 hover:text-text-primary flex h-9 w-full items-center justify-center rounded-lg transition-colors",
                                    CONTROL_STATES,
                                    isActive &&
                                        "bg-card-lv2 [&>svg]:text-primary-light",
                                )}>
                                <Building2Icon className="text-text-tertiary size-4" />
                            </button>
                        </DropdownMenuTrigger>
                    </RailTooltip>
                    <DropdownMenuContent
                        side="right"
                        align="end"
                        className="w-56">
                        <DropdownMenuLabel>Organization</DropdownMenuLabel>
                        {/* The DS Link: with unsaved changes it points at them
                            instead of leaving, like every other link here. */}
                        {visible.map(({ icon: Icon, ...item }) => (
                            <Link
                                key={item.href}
                                href={item.href}
                                noHoverUnderline
                                className="block w-full text-inherit">
                                <DropdownMenuItem leftIcon={<Icon />}>
                                    {item.label}
                                    {item.locked && (
                                        <LockIcon
                                            aria-label="Higher plan"
                                            className="text-text-tertiary ml-auto size-3.5"
                                        />
                                    )}
                                </DropdownMenuItem>
                            </Link>
                        ))}
                    </DropdownMenuContent>
                </DropdownMenu>
            </div>
        );
    }

    return (
        // Eight pages visited far less than the ones above: folded unless
        // you're on one, so the rail fits a laptop screen without scrolling.
        <SidebarGroup label="Organization" collapsible active={isActive}>
            {visible.map((item) => (
                <SidebarItem
                    key={item.href}
                    href={item.href}
                    icon={item.icon}
                    label={item.label}
                    locked={item.locked}
                    active={isCurrent(item)}
                />
            ))}
        </SidebarGroup>
    );
};
