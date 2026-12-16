"use client";

import { useEffect, useRef, useState } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { Button } from "@components/ui/button";
import {
    Card,
    CardContent,
    CardFooter,
    CardHeader,
    CardTitle,
} from "@components/ui/card";
import { Spinner } from "@components/ui/spinner";
import { toast } from "@components/ui/toaster/use-toast";
import { createCodeManagementIntegration } from "@services/codeManagement/fetch";
import { ORGANIZATIONS_PATHS } from "@services/organizations";
import { startGithubInstallationAuthorization } from "@services/setup/github-installation-authorization";
import { useGetGithubIntegrationByInstallId } from "@services/setup/hooks";
import { InstallationStatus } from "@services/setup/types";
import { deleteCookie, getCookie } from "cookies-next/client";
import { CopyIcon } from "lucide-react";
import {
    GITHUB_CODE_PARAM,
    GITHUB_ERROR_PARAM,
    GITHUB_STATE_PARAM,
    githubAuthorizationErrorMessage,
} from "src/core/integrations/github-installation-authorization";
import {
    githubIntegrationReturnPath,
    keepPendingGithubInstallation,
} from "src/core/integrations/pending-github-installation";
import { PlatformType } from "src/core/types";
import { apiErrorMessage } from "src/core/utils/api-error";
import { axiosAuthorized } from "src/core/utils/axios";

type Step = "checking" | "creating" | "success" | "needs-account" | "failed";

export type IntegrationTeam = { uuid: string; name?: string };

export default function GithubIntegrationClient({
    signedIn = false,
    defaultTeam = null,
}: {
    signedIn?: boolean;
    /** The signed-in user's team, for an install no team in settings started. */
    defaultTeam?: IntegrationTeam | null;
}) {
    const router = useRouter();
    const searchParams = useSearchParams();
    const installationId = searchParams.get("installation_id");
    // Back from GitHub's user authorization (see
    // github-installation-authorization).
    const githubCode = searchParams.get(GITHUB_CODE_PARAM);
    const githubState = searchParams.get(GITHUB_STATE_PARAM);
    const githubError = searchParams.get(GITHUB_ERROR_PARAM);

    const { data, isLoading, error } = useGetGithubIntegrationByInstallId(
        installationId ?? "",
    );

    const [step, setStep] = useState<Step>("checking");
    const [organizationName, setOrganizationName] = useState<
        string | undefined
    >();
    const [failureMessage, setFailureMessage] = useState<string | undefined>();
    const creatingRef = useRef(false);

    const returnPath = installationId
        ? githubIntegrationReturnPath(installationId)
        : "/";

    function copyLink() {
        navigator.clipboard.writeText(`${window.location.origin}${returnPath}`);

        toast({
            title: "Copied to clipboard",
            variant: "info",
        });
    }

    useEffect(() => {
        // No team to link to: keep the installation for the onboarding's Git
        // step. A signed-in user without a workspace goes there now; a
        // visitor creates an account or logs in first.
        const deferToOnboarding = (): void => {
            keepPendingGithubInstallation(installationId!);
            if (signedIn) {
                router.replace("/setup");
                return;
            }
            setStep("needs-account");
        };

        if (githubError) {
            setFailureMessage(githubAuthorizationErrorMessage(githubError));
            setStep("failed");
            return;
        }

        if (!installationId) {
            setStep("failed");
            return;
        }
        if (isLoading) return;

        if (data?.status === InstallationStatus.SUCCESS) {
            setStep("success");
            return;
        }

        if (error) {
            setStep("failed");
            return;
        }

        if (creatingRef.current) return;

        const teamCookie = getCookie("selectedTeam");
        const pickedTeam = (() => {
            if (!teamCookie || typeof teamCookie !== "string") return null;
            try {
                return JSON.parse(teamCookie) as {
                    uuid?: string;
                    name?: string;
                };
            } catch {
                return null;
            }
        })();
        // An install started from the onboarding never lands here: proxy.ts
        // leaves it on the setup page. Without a team picked in settings, a
        // signed-in user links to their own team.
        const team = pickedTeam?.uuid
            ? pickedTeam
            : signedIn
              ? defaultTeam
              : null;

        if (!team?.uuid) {
            deferToOnboarding();
            return;
        }

        creatingRef.current = true;
        setStep("creating");

        if (!githubCode || !githubState) {
            startGithubInstallationAuthorization(
                installationId,
                `/github-integration?installation_id=${encodeURIComponent(installationId)}`,
            ).catch((err) => {
                console.error("[GithubIntegration] authorization failed", err);
                setFailureMessage(apiErrorMessage(err));
                setStep("failed");
                creatingRef.current = false;
            });
            return;
        }

        (async () => {
            try {
                const orgIdResp = await axiosAuthorized.fetcher<string>(
                    ORGANIZATIONS_PATHS.ORGANIZATION_ID,
                );
                const organizationId =
                    typeof orgIdResp === "string"
                        ? orgIdResp
                        : ((orgIdResp as { data?: string })?.data ?? "");

                if (!organizationId) {
                    creatingRef.current = false;
                    deferToOnboarding();
                    return;
                }

                const response = await createCodeManagementIntegration({
                    integrationType: PlatformType.GITHUB,
                    installationId,
                    githubCode,
                    githubState,
                    organizationAndTeamData: {
                        organizationId,
                        teamId: team.uuid!,
                    },
                });

                const status = response?.data?.status;

                if (status === "SUCCESS") {
                    setOrganizationName(team.name);
                    setStep("success");
                    deleteCookie("selectedTeam");
                    const connectionId = response?.data?.integrationId;
                    router.replace(
                        connectionId
                            ? `/settings/git/repositories?connectionId=${encodeURIComponent(connectionId)}`
                            : "/settings/git/repositories",
                    );
                    return;
                }

                if (status === "NO_ORGANIZATION") {
                    toast({
                        title: "Integration with GitHub failed",
                        description:
                            "Personal accounts are not supported. Try again with an organization.",
                        variant: "warning",
                    });
                    setStep("failed");
                    return;
                }

                if (status === "NO_REPOSITORIES") {
                    toast({
                        title: "No repositories found in GitHub",
                        description:
                            "No repositories are visible to the installation, or permissions are missing.",
                        variant: "warning",
                    });
                    setStep("failed");
                    return;
                }

                setStep("failed");
            } catch (err) {
                console.error("[GithubIntegration] failed to create", err);
                setFailureMessage(apiErrorMessage(err));
                setStep("failed");
            } finally {
                creatingRef.current = false;
            }
        })();
    }, [
        data,
        error,
        installationId,
        isLoading,
        router,
        githubCode,
        githubState,
        githubError,
        signedIn,
        defaultTeam,
    ]);

    if (
        step === "checking" ||
        step === "creating" ||
        (isLoading && !githubError)
    ) {
        return (
            <div className="flex h-full w-full items-center justify-center">
                <Spinner />
            </div>
        );
    }

    if (step === "success") {
        return (
            <div className="flex h-full w-full items-center justify-center">
                <Card className="w-lg">
                    <CardHeader>
                        <CardTitle>
                            {organizationName ? (
                                <>
                                    GitHub integration with{" "}
                                    <span className="text-primary-light">
                                        {organizationName}
                                    </span>{" "}
                                    successfully completed!
                                </>
                            ) : (
                                "GitHub integration successfully completed!"
                            )}
                        </CardTitle>
                    </CardHeader>

                    <CardContent>
                        <p className="text-text-secondary text-sm">
                            You can now close this window.
                        </p>
                    </CardContent>
                </Card>
            </div>
        );
    }

    if (step === "failed") {
        return (
            <div className="flex h-full w-full items-center justify-center">
                <Card className="w-lg">
                    <CardHeader>
                        <CardTitle>
                            The GitHub integration could not be completed.
                        </CardTitle>
                    </CardHeader>

                    <CardContent>
                        <p className="text-text-secondary text-sm">
                            {failureMessage ??
                                "We could not finish the installation handshake. Try again in a moment, or contact support if it persists."}
                        </p>
                    </CardContent>
                </Card>
            </div>
        );
    }

    return (
        <div className="flex h-full w-full items-center justify-center">
            <Card className="w-lg">
                <CardHeader>
                    <CardTitle>Kody is installed on GitHub</CardTitle>
                </CardHeader>

                <CardContent className="flex flex-col gap-3">
                    <p className="text-text-secondary text-sm">
                        Create your Kodus account to finish the setup. This
                        installation is connected for you at the Git step.
                    </p>
                    <p className="text-text-secondary text-sm">
                        Someone else manages Kodus for your team? Send them this
                        link.
                    </p>
                </CardContent>

                <CardFooter className="justify-between">
                    <Button
                        size="md"
                        variant="cancel"
                        className="px-0"
                        leftIcon={<CopyIcon />}
                        onClick={copyLink}>
                        Copy link
                    </Button>

                    <div className="flex gap-2">
                        <Button
                            size="md"
                            variant="helper"
                            onClick={() =>
                                router.push(
                                    `/sign-in?callbackUrl=${encodeURIComponent(returnPath)}`,
                                )
                            }>
                            Log in
                        </Button>
                        <Button
                            size="md"
                            variant="primary"
                            onClick={() => router.push("/sign-up")}>
                            Create account
                        </Button>
                    </div>
                </CardFooter>
            </Card>
        </div>
    );
}
