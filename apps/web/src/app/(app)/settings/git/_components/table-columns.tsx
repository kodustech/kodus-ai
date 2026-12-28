"use client";

import { useRouter } from "next/navigation";
import { Button } from "@components/ui/button";
import {
    DataTableColumnHeader,
    type DataTableColumnDef,
} from "@components/ui/data-table";
import {
    DropdownMenu,
    DropdownMenuContent,
    DropdownMenuItem,
    DropdownMenuTrigger,
} from "@components/ui/dropdown-menu";
import { magicModal } from "@components/ui/magic-modal";
import { toast } from "@components/ui/toaster/use-toast";
import { useReactQueryInvalidateQueries } from "@hooks/use-invalidate-queries";
import { removeRepository } from "@services/codeManagement/fetch";
import { INTEGRATION_CONFIG } from "@services/integrations/integrationConfig";
import { type RepositoryRow } from "@services/integrations/integrationConfig/fetch";
import { PARAMETERS_PATHS } from "@services/parameters";
import { updateCodeReviewParameterRepositories } from "@services/parameters/fetch";
import { ParametersConfigKey } from "@services/parameters/types";
import { usePermission } from "@services/permissions/hooks";
import { Action, ResourceType } from "@services/permissions/types";
import { Ellipsis, Trash2Icon } from "lucide-react";
import { useSelectedTeamId } from "src/core/providers/selected-team-context";
import { IntegrationCategory } from "src/core/types";
import { revalidateServerSidePath } from "src/core/utils/revalidate-server-side";

import { DeleteModal } from "./_modals/remove-repository-modal";

export const createColumns = (
    repositoryCount: number,
): DataTableColumnDef<RepositoryRow>[] => [
    {
        id: "name",
        header: ({ column }) => (
            <DataTableColumnHeader column={column} title="Name" />
        ),
        accessorFn: ({ organizationName, name }) =>
            `${organizationName}/${name}`,

        cell: ({ row }) => (
            <span className="text-sm">
                <span className="text-text-tertiary">
                    {row.original.organizationName}/
                </span>
                <span className="text-text-primary font-medium">
                    {row.original.name}
                </span>
            </span>
        ),
    },
    {
        id: "actions",
        meta: { align: "right" },

        cell: function RepositoryActions({ row }) {
            const router = useRouter();
            const { teamId } = useSelectedTeamId();
            const { generateQueryKey, resetQueries, invalidateQueries } =
                useReactQueryInvalidateQueries();
            const canDelete = usePermission(
                Action.Delete,
                ResourceType.GitSettings,
            );

            const saveSelectedRepositoriesAction = async () => {
                const { connectionId, id } = row.original;
                try {
                    if (!connectionId) throw new Error("Missing connection");
                    await removeRepository(teamId, connectionId, id);
                } catch {
                    toast({
                        variant: "danger",
                        title: "Could not remove repository",
                        description:
                            "Reload the page to check the current selection and try again.",
                    });
                    return;
                }

                await updateCodeReviewParameterRepositories(teamId);

                toast({
                    variant: "success",
                    title: "Integration removed",
                    description: (
                        <>
                            Integration with{" "}
                            <span className="text-danger">
                                {row.original.organizationName}/
                                {row.original.name}
                            </span>{" "}
                            was removed.
                        </>
                    ),
                });

                await Promise.all([
                    resetQueries({
                        type: "all",
                        queryKey: generateQueryKey(
                            PARAMETERS_PATHS.GET_BY_KEY,
                            {
                                params: {
                                    key: ParametersConfigKey.CODE_REVIEW_CONFIG,
                                    teamId,
                                },
                            },
                        ),
                    }),

                    invalidateQueries({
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
                    }),
                    revalidateServerSidePath("/settings/git"),
                ]);

                router.refresh();
            };

            return (
                <DropdownMenu>
                    <DropdownMenuTrigger asChild>
                        <Button
                            variant="helper"
                            size="icon-xs"
                            aria-label={`Actions for ${row.original.organizationName}/${row.original.name}`}>
                            <Ellipsis />
                        </Button>
                    </DropdownMenuTrigger>

                    <DropdownMenuContent align="end">
                        <DropdownMenuItem
                            leftIcon={<Trash2Icon />}
                            disabled={!canDelete || repositoryCount === 1}
                            className="text-danger"
                            onClick={async () => {
                                magicModal.show(() => (
                                    <DeleteModal
                                        repository={row.original}
                                        saveFn={saveSelectedRepositoriesAction}
                                    />
                                ));
                            }}>
                            Remove repository
                        </DropdownMenuItem>
                    </DropdownMenuContent>
                </DropdownMenu>
            );
        },
    },
];
