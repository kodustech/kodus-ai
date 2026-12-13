"use client";

import { useEffect, useRef, useState } from "react";
import { GitTokenDocs } from "@components/system/git-token-docs";
import { Button } from "@components/ui/button";
import { Card, CardHeader } from "@components/ui/card";
import {
    Collapsible,
    CollapsibleContent,
    CollapsibleTrigger,
} from "@components/ui/collapsible";
import {
    Dialog,
    DialogContent,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@components/ui/dialog";
import { FormControl } from "@components/ui/form-control";
import { Input } from "@components/ui/input";
import { magicModal } from "@components/ui/magic-modal";
import { toast } from "@components/ui/toaster/use-toast";
import { Switch } from "@components/ui/switch";
import { useAsyncAction } from "@hooks/use-async-action";
import { createCodeManagementIntegration } from "@services/codeManagement/fetch";
import { INTEGRATION_CONFIG } from "@services/integrations/integrationConfig";
import { useReactQueryInvalidateQueries } from "@hooks/use-invalidate-queries";
import { Save } from "lucide-react";
import { AuthMode, IntegrationCategory, PlatformType } from "src/core/types";
import { setIntegrationError } from "src/core/utils/extract-error-message";
import { revalidateServerSidePath } from "src/core/utils/revalidate-server-side";

// Token-based providers shown on the connected card. GitHub is excluded: its
// connected flow is OAuth-app driven, so there is no PAT to rotate from here.
// Azure Repos and Bitbucket are excluded too: this modal sends only a token
// and a host, while Azure validates an org name, Bitbucket Cloud
// authenticates with an email and Bitbucket Data Center with BASIC auth.
const UPDATE_TOKEN_PLATFORMS: Partial<
    Record<Lowercase<PlatformType>, PlatformType>
> = {
    gitlab: PlatformType.GITLAB,
    forgejo: PlatformType.FORGEJO,
};

type UpdateTokenPlatformKey = keyof typeof UPDATE_TOKEN_PLATFORMS;

// Providers that can point at a self-hosted instance and therefore need an
// optional instance URL alongside the token (GitLab self-hosted, Bitbucket DC,
// Forgejo, GitHub Enterprise share the same host field on the backend).
const SELF_HOSTED_KEYS = new Set(["gitlab", "forgejo"]);

type Props = {
    /** Existing self-hosted instance URL, when this connection has one. */
    host?: string;
    /** Lowercase integration key, e.g. `gitlab`. */
    platformKey: UpdateTokenPlatformKey;
    platformName: string;
    teamId: string;
    /** The Git connection whose token is rotated. */
    connectionId?: string;
};

export const UpdateTokenIntegrationModal = ({
    host,
    platformKey,
    platformName,
    teamId,
    connectionId,
}: Props) => {
    const initialHost = host?.trim() ?? "";
    const [token, setToken] = useState("");
    const [error, setError] = useState({ message: "" });
    const [selfhosted, setSelfhosted] = useState(!!initialHost);
    const [selfHostedUrl, setSelfHostedUrl] = useState(initialHost);

    const { invalidateQueries, generateQueryKey } =
        useReactQueryInvalidateQueries();

    // Fields stay editable while a link is pending; a refusal that lands
    // after an edit or a mode switch answers a submission no longer shown.
    const editsRef = useRef(0);

    useEffect(() => {
        editsRef.current += 1;
        setError({ message: "" });
    }, [token, selfhosted, selfHostedUrl]);

    const integrationType = UPDATE_TOKEN_PLATFORMS[platformKey];

    const canSubmit =
        !!token.trim() &&
        !error.message &&
        (!selfhosted || !!selfHostedUrl.trim());

    const [updateToken, { loading }] = useAsyncAction(async () => {
        if (!integrationType) return;
        magicModal.lock();
        const submittedAt = editsRef.current;

        try {
            const response = await createCodeManagementIntegration({
                integrationType,
                authMode: AuthMode.TOKEN,
                token: token.trim(),
                host: selfhosted ? selfHostedUrl.trim() : undefined,
                organizationAndTeamData: {
                    teamId,
                },
                connectionId,
            });

            // The endpoint can answer 200 with a status that is not SUCCESS —
            // the token validates but sees no repository. Claiming "token
            // updated" over that would hide the real outcome, so check it the
            // way the connect flow does in _providers/helpers.tsx.
            const status = (response as { data?: { status?: string } } | undefined)
                ?.data?.status;

            if (status && status !== "SUCCESS") {
                magicModal.unlock();

                // Name only the cause the server reported: an unexpected
                // status must not blame the account on its own.
                let description: string;
                if (status === "NO_REPOSITORIES") {
                    description =
                        "The token validated but cannot see any repository: check its scope and permissions.";
                } else if (status === "NO_ORGANIZATION") {
                    description =
                        "The token validated but the account is not usable as a connection: personal organizations are not supported.";
                } else {
                    description =
                        "The token validated but the account is not usable as a connection.";
                }

                toast({
                    variant: "danger",
                    title: `${platformName} token not applied`,
                    description,
                });
                return;
            }

            toast({
                variant: "success",
                title: `${platformName} token updated`,
                description: "Applied to the existing integration.",
            });

            await invalidateQueries({
                type: "all",
                queryKey: generateQueryKey(
                    INTEGRATION_CONFIG.GET_INTEGRATION_CONFIG_BY_CATEGORY,
                    {
                        params: {
                            teamId,
                            integrationCategory:
                                IntegrationCategory.CODE_MANAGEMENT,
                        },
                    },
                ),
            });
            await revalidateServerSidePath("/settings/git");

            magicModal.hide();
        } catch (caught) {
            magicModal.unlock();
            if (editsRef.current !== submittedAt) return;

            setIntegrationError(caught, setError);
        }
    });

    // Not a token-rotatable provider (e.g. Github OAuth-app) — nothing to show.
    if (!integrationType) {
        return null;
    }

    return (
        <Dialog open onOpenChange={() => magicModal.hide()}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>
                        <span>{platformName}</span> - Update token
                    </DialogTitle>
                </DialogHeader>

                <p className="text-text-secondary text-sm">
                    Replaces the stored personal access token in place. Webhooks
                    and selected repositories are kept.
                </p>

                <FormControl.Root>
                    <FormControl.Input>
                        <Input
                            type="password"
                            value={token}
                            error={error.message}
                            onChange={(e) => setToken(e.target.value)}
                            placeholder="Personal Access Token"
                        />

                        <FormControl.Error>{error.message}</FormControl.Error>
                    </FormControl.Input>
                </FormControl.Root>

                {SELF_HOSTED_KEYS.has(platformKey) && (
                    <Collapsible
                        open={selfhosted}
                        onOpenChange={(open) => setSelfhosted(open)}
                        className="mt-2 flex flex-col gap-1">
                        <CollapsibleTrigger asChild>
                            <Button
                                type="button"
                                variant="helper"
                                size="lg"
                                className="w-full items-center justify-between py-4">
                                <FormControl.Label className="mb-0">
                                    Self-hosted
                                </FormControl.Label>

                                <Switch decorative checked={selfhosted} />
                            </Button>
                        </CollapsibleTrigger>

                        <CollapsibleContent>
                            <Card color="lv1">
                                <CardHeader>
                                    <FormControl.Root>
                                        <FormControl.Label htmlFor="selfhosted-url">
                                            {platformName} URL
                                        </FormControl.Label>

                                        <FormControl.Input>
                                            <Input
                                                id="selfhosted-url"
                                                value={selfHostedUrl}
                                                onChange={(e) =>
                                                    setSelfHostedUrl(
                                                        e.target.value,
                                                    )
                                                }
                                                placeholder="Enter the URL of your server"
                                            />
                                        </FormControl.Input>
                                    </FormControl.Root>
                                </CardHeader>
                            </Card>
                        </CollapsibleContent>
                    </Collapsible>
                )}

                <GitTokenDocs provider={platformKey} />

                <DialogFooter>
                    <Button
                        size="md"
                        onClick={updateToken}
                        variant="primary"
                        loading={loading}
                        leftIcon={<Save />}
                        disabled={!canSubmit}>
                        Update token
                    </Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
};