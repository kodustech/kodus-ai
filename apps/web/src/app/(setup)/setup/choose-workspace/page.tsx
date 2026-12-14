"use client";

import { useEffect, useState } from "react";
import { useRouter } from "next/navigation";
import { Alert, AlertDescription, AlertTitle } from "@components/ui/alert";
import { Button } from "@components/ui/button";
import { Card, CardHeader } from "@components/ui/card";
import { Checkbox } from "@components/ui/checkbox";
import { Heading } from "@components/ui/heading";
import { SvgKodus } from "@components/ui/icons/SvgKodus";
import { Label } from "@components/ui/label";
import { Link } from "@components/ui/link";
import { Page } from "@components/ui/page";
import { Spinner } from "@components/ui/spinner";
import { useConfig } from "@providers/ConfigProvider";
import { joinOrganization } from "@services/users/fetch";
import { isAxiosError } from "axios";
import { ArrowRight, MailIcon } from "lucide-react";
import { useAuth } from "src/core/providers/auth.provider";
import type { AwaitedReturnType } from "src/core/types";
import { getOrganizationsByDomain } from "src/lib/auth/fetchers";

import { StepIndicators } from "../_components/step-indicators";
import { useGoToStep } from "../_hooks/use-goto-step";

// The API refuses to join by email domain until the address is verified,
// and says how to verify it (see join-organization.use-case.ts).
const EMAIL_VERIFICATION_ERROR_KEYS = [
    "EMAIL_CONFIRMATION_SENT",
    "EMAIL_NOT_VERIFIED",
] as const;

type JoinBlocked = {
    key: (typeof EMAIL_VERIFICATION_ERROR_KEYS)[number];
    message: string;
};

const readJoinBlocked = (error: unknown): JoinBlocked | null => {
    if (!isAxiosError(error)) return null;
    const data = error.response?.data as
        { error_key?: string; message?: string } | undefined;
    const key = EMAIL_VERIFICATION_ERROR_KEYS.find(
        (k) => k === data?.error_key,
    );
    return key && data?.message ? { key, message: data.message } : null;
};

export default function ChooseWorkspacePage() {
    const cfg = useConfig();
    useGoToStep();

    const router = useRouter();
    const { userId, email, refreshAccessTokens } = useAuth();
    const domain = email?.split("@")[1];

    const [isLoading, setIsLoading] = useState(true);
    const [matchedOrganizations, setMatchedOrganizations] = useState<
        Array<AwaitedReturnType<typeof getOrganizationsByDomain>[0]>
    >([]);
    const [selectedOrganization, setSelectedOrganization] = useState<
        string | undefined
    >(undefined);
    const [isSubmitting, setIsSubmitting] = useState(false);
    const [joinBlocked, setJoinBlocked] = useState<JoinBlocked | null>(null);

    useEffect(() => {
        if (!domain) {
            setIsLoading(false);
            return;
        }

        const getMatchedOrganizations = async () => {
            try {
                const matchedOrganizations =
                    await getOrganizationsByDomain(domain);

                setMatchedOrganizations(matchedOrganizations);
            } catch (error) {
                console.error("Error fetching organizations by domain:", error);
            } finally {
                setIsLoading(false);
            }
        };

        getMatchedOrganizations();
    }, [domain]);

    useEffect(() => {
        if (!isLoading && matchedOrganizations.length === 0) {
            router.push("/setup/creating-workspace");
        }
    }, [isLoading, matchedOrganizations, router]);

    const handleSelectOrganization = (orgId: string) => {
        setSelectedOrganization((current) =>
            current === orgId ? undefined : orgId,
        );
    };

    const handleSubmit = async () => {
        if (!selectedOrganization) return;
        if (!userId) return;

        setIsSubmitting(true);
        setJoinBlocked(null);
        try {
            await joinOrganization(userId, selectedOrganization);

            await refreshAccessTokens();

            window.location.href = "/";
        } catch (error) {
            const blocked = readJoinBlocked(error);
            if (blocked) {
                setJoinBlocked(blocked);
                return;
            }
            console.error("Failed to update user:", error);
        } finally {
            setIsSubmitting(false);
        }
    };

    const handleCreateNew = () => {
        router.push("/setup/creating-workspace");
    };

    if (matchedOrganizations.length === 0) {
        return null;
    }

    const loading = (
        <>
            <div className="flex flex-col gap-2">
                <Heading variant="h2">Verifying some information...</Heading>
                <p className="text-text-secondary text-sm">
                    We are verifying if there are organizations associated with
                    your email domain.
                </p>
            </div>
            <div className="max-h-[30vh] w-full">
                <Spinner />
            </div>
        </>
    );

    const withData = (
        <>
            <div className="flex flex-col gap-2">
                <Heading variant="h2">We found some organizations!</Heading>
                <p className="text-text-secondary text-sm">
                    We found organizations associated with your email domain.
                    Select one to join or create a new organization.
                </p>
            </div>
            <div className="kodus-scroll max-h-[400px] min-h-0 w-full overflow-y-auto pr-2">
                <div className="flex w-full flex-col gap-3">
                    {matchedOrganizations.map((org) => (
                        <Card key={org.uuid}>
                            <CardHeader className="flex flex-row items-center gap-3 px-5 py-4">
                                <Checkbox
                                    id={org.uuid}
                                    className="flex-shrink-0 self-center"
                                    checked={selectedOrganization === org.uuid}
                                    onCheckedChange={() =>
                                        handleSelectOrganization(org.uuid)
                                    }
                                />
                                <Label
                                    htmlFor={org.uuid}
                                    className="min-w-0 flex-1 cursor-pointer [overflow-wrap:anywhere]">
                                    {org.name}
                                </Label>
                            </CardHeader>
                        </Card>
                    ))}
                </div>
            </div>
            {joinBlocked && (
                <Alert
                    variant={
                        joinBlocked.key === "EMAIL_CONFIRMATION_SENT"
                            ? "info"
                            : "warning"
                    }>
                    <MailIcon />
                    <AlertTitle>
                        {joinBlocked.key === "EMAIL_CONFIRMATION_SENT"
                            ? "Confirm your email first"
                            : "Your email address isn't confirmed"}
                    </AlertTitle>
                    <AlertDescription>{joinBlocked.message}</AlertDescription>
                </Alert>
            )}
            <div className="flex flex-col gap-4">
                <Button
                    size="lg"
                    variant="primary"
                    className="w-full"
                    rightIcon={<ArrowRight />}
                    onClick={handleSubmit}
                    disabled={!selectedOrganization || isSubmitting}>
                    Continue
                </Button>
                <Button
                    size="md"
                    variant="helper"
                    className="w-full"
                    onClick={handleCreateNew}
                    disabled={isSubmitting}>
                    Create a new organization
                </Button>
                <div className="text-text-secondary text-center text-xs">
                    If you don't see your organization,{" "}
                    <Link
                        target="_blank"
                        href={cfg.supportDiscordInviteUrl || ""}>
                        contact support
                    </Link>
                    .
                </div>
            </div>
        </>
    );

    return (
        <Page.Root className="mx-auto flex min-h-full w-full flex-row p-6">
            <div className="bg-card-lv1 hidden flex-10 flex-col justify-center gap-10 rounded-3xl p-12 md:flex">
                <div className="flex-1 overflow-hidden rounded-3xl">
                    <video
                        loop
                        muted
                        autoPlay
                        playsInline
                        disablePictureInPicture
                        className="h-full w-full object-contain"
                        src="/assets/videos/setup/learn-with-your-context.webm"
                    />
                </div>
            </div>

            <div className="flex min-w-0 flex-14 flex-col justify-start gap-10 pt-6 pb-10 md:gap-20 md:px-10 md:pt-50">
                <div className="flex flex-col items-center gap-10">
                    <div className="flex w-full max-w-96 flex-col gap-10">
                        <StepIndicators.Auto />

                        {isLoading ? loading : withData}
                    </div>
                </div>
            </div>
        </Page.Root>
    );
}
