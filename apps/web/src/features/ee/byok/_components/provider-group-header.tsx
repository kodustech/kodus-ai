"use client";

import { useState } from "react";
import Link from "next/link";
import { Button } from "@components/ui/button";
import { Card, CardContent } from "@components/ui/card";
import {
    Collapsible,
    CollapsibleContent,
    CollapsibleIndicator,
    CollapsibleTrigger,
} from "@components/ui/collapsible";
import {
    useChatGptPlanStatus,
    type ChatGptPlanStatus,
} from "@services/organizationParameters/chatgpt-plan";
import { formatUsd } from "@services/usage/format";
import {
    AlertTriangleIcon,
    ArrowUpRight,
    CheckCircle2Icon,
    CoinsIcon,
    KeyRoundIcon,
    PencilIcon,
} from "lucide-react";

import { isChatGptPlanProvider } from "../_data/chatgpt-plan";
import { isPlatformFundedProvider } from "../_data/platform-funded";
import { PROVIDER_LABELS } from "../_data/provider-labels";
import {
    KODUS_CREDITS_PATH,
    useKodusCreditBalance,
} from "../_hooks/use-kodus-credit-balance";
import type { BYOKCredential } from "../_types";
import { maskKey } from "../_utils";
import { ProviderLogo } from "./provider-logo";

/**
 * Collapsible provider group. The credential lives on the HEADER (masked key +
 * [Rotate]) — never on the per-model rows below it (SLICE 2). Open by default
 * when the group is small (≤3 models); the parent can force it via `defaultOpen`
 * (e.g. auto-collapse a freshly added group once several providers exist).
 *
 * `credential.apiKey` is already the server-masked `••••` display string; it is
 * only ever rendered, never re-sent. [Rotate] hands control back to the parent,
 * which builds the v2 blob with the blank-key keep rule.
 */
export function ProviderGroupHeader({
    credential,
    modelCount,
    defaultOpen,
    onRotate,
    children,
}: {
    credential: BYOKCredential;
    modelCount: number;
    defaultOpen?: boolean;
    onRotate?: () => void;
    children: React.ReactNode;
}) {
    const providerLabel =
        PROVIDER_LABELS[credential.provider] ?? credential.provider;
    // A platform-funded credential (Kodus) carries no key: there is nothing
    // to mask and nothing to rotate — usage is billed to the org's credits.
    const platformFunded = isPlatformFundedProvider(credential.provider);
    // A ChatGPT plan credential carries no key either: its state is whether the
    // org is signed in.
    const chatGptPlan = isChatGptPlanProvider(credential.provider);
    const planStatus = useChatGptPlanStatus(chatGptPlan);
    // Controlled so the header's Top up can open the group and reveal the
    // wallet strip inside it. The Kodus card is the wallet's home: it opens
    // by default (the balance is what the user came to see), and /byok#kodus
    // lands on it.
    const [open, setOpen] = useState(
        platformFunded || (defaultOpen ?? modelCount <= 3),
    );
    // The Kodus group is the thing the balance pays for, so the balance sits
    // on it — where a key would sit for any other provider.
    const credits = useKodusCreditBalance();
    const balanceLabel =
        typeof credits.balanceUsd === "number"
            ? formatUsd(credits.balanceUsd)
            : "—";
    const balanceTone = credits.exhausted
        ? "text-danger"
        : credits.low
          ? "text-warning"
          : "text-text-tertiary";

    return (
        <Card color="lv1" id={platformFunded ? "kodus" : undefined}>
            <Collapsible open={open} onOpenChange={setOpen}>
                <div className="flex items-center justify-between gap-3 px-4 py-3">
                    <CollapsibleTrigger asChild>
                        <button
                            type="button"
                            className="group/trigger flex min-w-0 flex-1 items-center gap-3 text-left">
                            <CollapsibleIndicator />
                            <ProviderLogo
                                provider={credential.provider}
                                label={providerLabel}
                                className="size-9"
                            />
                            <span className="flex min-w-0 flex-col gap-0.5">
                                <span className="text-text-primary text-sm font-semibold text-balance">
                                    {providerLabel}
                                </span>
                                <span className="text-text-tertiary flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs">
                                    {platformFunded ? (
                                        <span
                                            className={`flex items-center gap-1.5 tabular-nums ${balanceTone}`}
                                            data-testid="kodus-provider-balance">
                                            <CoinsIcon size={12} />
                                            {credits.neverFunded
                                                ? `No credits yet · add some to start reviewing`
                                                : credits.exhausted
                                                  ? credits.routedThroughKodus
                                                    ? `Credits used up · reviews paused`
                                                    : `Credits used up · nothing routed here`
                                                  : `${balanceLabel} credits · no key needed`}
                                        </span>
                                    ) : chatGptPlan ? (
                                        <ChatGptPlanState
                                            status={planStatus.data}
                                            loading={planStatus.isLoading}
                                        />
                                    ) : (
                                        <span className="flex items-center gap-1.5 font-mono">
                                            <KeyRoundIcon size={12} />
                                            {maskKey(credential.apiKey)}
                                        </span>
                                    )}
                                    <span aria-hidden>·</span>
                                    <span className="tabular-nums">
                                        {modelCount}{" "}
                                        {modelCount === 1 ? "model" : "models"}
                                    </span>
                                </span>
                            </span>
                        </button>
                    </CollapsibleTrigger>

                    {/* Only a shortcut to the wallet below, so it earns its
                        place only while the group is closed. Expanded, the real
                        top-up buttons are a few pixels away and this repeated
                        their label — two "Top up" buttons on one card, doing
                        different things. Never primary either: the payment is
                        down there, not here. */}
                    {platformFunded && !open && (
                        <Link href={KODUS_CREDITS_PATH}>
                            <Button
                                decorative
                                size="xs"
                                variant="helper"
                                leftIcon={<CoinsIcon />}>
                                {credits.neverFunded
                                    ? "Add credits"
                                    : "Manage balance"}
                            </Button>
                        </Link>
                    )}

                    {onRotate && !platformFunded && (
                        <Button
                            size="xs"
                            variant="helper"
                            leftIcon={<PencilIcon />}
                            onClick={onRotate}>
                            {chatGptPlan ? "Manage account" : "Edit provider"}
                        </Button>
                    )}
                </div>

                <CollapsibleContent className="px-4">
                    {platformFunded && (
                        <div className="border-card-lv3/60 mb-3 flex flex-wrap items-center justify-between gap-2 border-b pb-3 text-xs">
                            <span className="text-text-secondary flex items-center gap-2">
                                <CoinsIcon
                                    size={13}
                                    className="text-text-tertiary shrink-0"
                                />
                                <span>
                                    Billed from your organization&apos;s prepaid
                                    balance
                                    {credits.known &&
                                    typeof credits.balanceUsd === "number" ? (
                                        <strong className="text-text-primary ml-1.5 font-medium tabular-nums">
                                            {formatUsd(credits.balanceUsd)}
                                        </strong>
                                    ) : null}
                                    .
                                </span>
                            </span>
                            <Link
                                href={KODUS_CREDITS_PATH}
                                className="text-text-secondary hover:text-text-primary inline-flex items-center gap-1 font-medium transition-colors">
                                Manage in Billing
                                <ArrowUpRight className="size-3.5" />
                            </Link>
                        </div>
                    )}
                    <CardContent className="p-0">{children}</CardContent>
                </CollapsibleContent>
            </Collapsible>
        </Card>
    );
}

/** The ChatGPT plan credential's connection state, in place of a masked key. */
function ChatGptPlanState({
    status,
    loading,
}: {
    status?: ChatGptPlanStatus;
    loading: boolean;
}) {
    if (loading) return <span>Checking ChatGPT connection…</span>;
    if (status?.status === "connected") {
        return (
            <span className="text-success flex items-center gap-1.5">
                <CheckCircle2Icon size={12} />
                {status.email ? `Connected as ${status.email}` : "Connected"}
            </span>
        );
    }
    return (
        <span className="text-warning flex items-center gap-1.5">
            <AlertTriangleIcon size={12} />
            {status?.status === "not_eligible"
                ? "Plan use not available for this account"
                : status?.status === "reauth_required"
                  ? "Sign in again to use the plan"
                  : "Not signed in to ChatGPT"}
        </span>
    );
}
